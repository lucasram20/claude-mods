import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { BRIDGE_VERSION, createAgentBridge, type AgentBridgeOptions } from '../core/bridge.ts'
import { bridgeHomeDir, openInBrowser } from '../core/profile.ts'
import {
  isPermissionMode,
  type ModelOption,
  type PermissionMode,
  type PlanEntry,
  type ProviderId,
  type ProviderStatus,
} from '../core/types.ts'
import { normalizeAcpToolCall, normalizePlanTodos } from '../core/tool-normalize.ts'
import {
  createPiPermissionHandler,
  openPiControlPanel,
  runPiAntigravityLogin,
  runPiAntigravityLogout,
  runPiClaudeLogin,
  runPiClaudeLogout,
  runPiCodexLogin,
  runPiCodexLogout,
  runPiKiroLogin,
  runPiKiroLogout,
} from './bridge-ui.ts'
import { extractLatestPiUserInput, PiEventWriter } from './stream.ts'
import {
  buildPiToolBlockPayload,
  formatPiLiveActivityWidget,
  PI_TOOL_BLOCK_CUSTOM_TYPE,
  renderPiToolBlocksMessage,
  type PiToolBlockDetails,
  type PiToolBlockEntry,
} from './tool-renderer.ts'
import type {
  PiExtensionAPI,
  PiExtensionContext,
  PiModelRef,
  PiProviderModelConfig,
  PiSimpleStreamOptions,
  PiThinkingLevel,
  PiThinkingLevelMap,
  PiTranscriptContext,
} from './types.ts'

export const PI_AGY_PROVIDER = 'agy-acp'
export const PI_KIRO_PROVIDER = 'kiro-acp'
export const PI_CLAUDE_PROVIDER = 'claude-acp'
export const PI_CODEX_PROVIDER = 'codex-acp'

export interface PiBridgeExtensionOptions extends AgentBridgeOptions {
  openBrowser?: (url: string) => Promise<void>
  /** Path to cached model catalog & preferences. Defaults to `~/.agent-bridge/pi-state.json`. */
  stateFile?: string
  /** Disable background startup probe (useful in deterministic unit tests). */
  autoProbe?: boolean
}

interface PersistedState {
  stateVersion?: number
  antigravity: ModelOption[]
  kiro: ModelOption[]
  claude: ModelOption[]
  codex: ModelOption[]
  permissionMode: PermissionMode
  kiroAgent?: string
}

const PI_THINKING_ORDER: readonly PiThinkingLevel[] = [
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]

/** Builds Pi's `thinkingLevelMap` so Shift+Tab cycles ONLY the real effort tiers each ACP model supports. */
export function buildPiThinkingLevelMap(effortLevels: readonly string[] | undefined): PiThinkingLevelMap | undefined {
  if (!effortLevels || effortLevels.length === 0) return undefined
  const set = new Set(effortLevels)
  const map: PiThinkingLevelMap = {
    off: set.has('none') ? 'none' : set.has('off') ? 'off' : null,
    minimal: set.has('minimal') ? 'minimal' : null,
    low: set.has('low') ? 'low' : null,
    medium: set.has('medium') ? 'medium' : null,
    high: set.has('high') ? 'high' : null,
    xhigh: set.has('xhigh') ? 'xhigh' : null,
    max: set.has('max') ? 'max' : null,
  }
  return Object.values(map).some((value) => typeof value === 'string') ? map : undefined
}

/** Resolves Pi's requested thinking level against `model.thinkingLevelMap` (clamping to the nearest supported tier). */
export function resolveEffortForPiModel(
  model: PiModelRef,
  reasoning: string | undefined,
): string | undefined {
  if (!reasoning) return undefined
  const map = model.thinkingLevelMap
  if (!map) return reasoning === 'off' ? undefined : reasoning
  const key = reasoning as PiThinkingLevel
  const direct = map[key]
  if (typeof direct === 'string' && direct) return direct
  if (reasoning === 'off') return undefined
  const idx = PI_THINKING_ORDER.indexOf(key)
  if (idx < 0) return undefined
  for (let delta = 1; delta < PI_THINKING_ORDER.length; delta += 1) {
    const lower = PI_THINKING_ORDER[idx - delta]
    if (lower && lower !== 'off' && typeof map[lower] === 'string' && map[lower]) return map[lower]!
    const higher = PI_THINKING_ORDER[idx + delta]
    if (higher && typeof map[higher] === 'string' && map[higher]) return map[higher]!
  }
  return undefined
}

function toPiModel(option: ModelOption, api: string): PiProviderModelConfig {
  const thinkingLevelMap = buildPiThinkingLevelMap(option.effortLevels)
  return {
    id: option.id,
    name: option.name || option.id,
    api,
    reasoning: Boolean(thinkingLevelMap),
    ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
    input: option.input ? [...option.input] : ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: option.contextWindow ?? 200_000,
    maxTokens: option.maxOutputTokens ?? 32_000,
  }
}

function loadState(file: string): PersistedState {
  const fresh: PersistedState = {
    stateVersion: 2,
    antigravity: [],
    kiro: [],
    claude: [],
    codex: [],
    permissionMode: 'host',
  }
  try {
    if (!existsSync(file)) return fresh
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<PersistedState>
    // Migrate auto-saved legacy v1 `'supervised'` default to `'host'` so Pi uses its own permissions cleanly.
    const rawMode = isPermissionMode(parsed.permissionMode) ? parsed.permissionMode : 'host'
    const permissionMode: PermissionMode =
      (parsed.stateVersion ?? 1) < 2 && rawMode === 'supervised' ? 'host' : rawMode
    return {
      stateVersion: 2,
      antigravity: Array.isArray(parsed.antigravity) ? parsed.antigravity : [],
      kiro: Array.isArray(parsed.kiro) ? parsed.kiro : [],
      claude: Array.isArray(parsed.claude) ? parsed.claude : [],
      codex: Array.isArray(parsed.codex) ? parsed.codex : [],
      permissionMode,
      ...(typeof parsed.kiroAgent === 'string' && parsed.kiroAgent ? { kiroAgent: parsed.kiroAgent } : {}),
    }
  } catch {
    return fresh
  }
}

function saveState(file: string, state: PersistedState): void {
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
  } catch {
    // Non-fatal: models still work in memory.
  }
}

function parseKiroLoginArgs(raw: string): { social?: 'google' | 'github'; license?: 'free' | 'pro' } {
  const tokens = raw.trim().split(/\s+/).filter(Boolean)
  let social: 'google' | 'github' | undefined
  let license: 'free' | 'pro' | undefined
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]
    const next = tokens[i + 1]
    if (token === '--social' && (next === 'google' || next === 'github')) {
      social = next
      i += 1
    } else if (token === '--license' && (next === 'free' || next === 'pro')) {
      license = next
      i += 1
    }
  }
  return { ...(social ? { social } : {}), ...(license ? { license } : {}) }
}

export function createPiExtension(extensionOptions: PiBridgeExtensionOptions = {}) {
  return function registerAgentBridge(pi: PiExtensionAPI): void {
    const bridge = createAgentBridge({
      clientInfo: { name: 'claude-mods-agent-bridge', version: BRIDGE_VERSION },
      ...extensionOptions,
    })
    const openUrl = extensionOptions.openBrowser ?? openInBrowser
    const stateFile = extensionOptions.stateFile ?? join(bridgeHomeDir(), 'pi-state.json')
    const state = loadState(stateFile)

    let currentCtx: PiExtensionContext | undefined
    const lastStatus: {
      antigravity?: ProviderStatus
      kiro?: ProviderStatus
      claude?: ProviderStatus
      codex?: ProviderStatus
    } = {}
    const boundSessions = new Map<string, string>()

    const showDirectMessage = (text: string, details?: unknown) => {
      pi.sendMessage(
        {
          customType: 'agent-bridge',
          content: text,
          display: true,
          ...(details !== undefined ? { details } : {}),
        },
        { triggerTurn: false },
      )
    }

    const runAcpStream = (
      provider: ProviderId,
      model: PiModelRef,
      context: PiTranscriptContext,
      options?: PiSimpleStreamOptions,
    ) => {
      const writer = new PiEventWriter(model)
      const { text: promptText, images } = extractLatestPiUserInput(context)
      if (!promptText && images.length === 0) {
        writer.fail(new Error('No user prompt provided.'))
        return writer.stream
      }

      const target =
        provider === 'antigravity'
          ? bridge.antigravity
          : provider === 'kiro'
            ? bridge.kiro
            : provider === 'claude'
              ? bridge.claude
              : bridge.codex
      const sessionKey = `${options?.sessionId ?? 'default'}:${provider}`
      const existingSessionId = boundSessions.get(sessionKey)
      const turnCwd = currentCtx?.cwd || process.cwd()
      const liveTools = new Map<string, PiToolBlockEntry>()
      let latestPlan: readonly PlanEntry[] = []
      const effort = resolveEffortForPiModel(model, options?.reasoning)

      const updateLiveWidget = () => {
        if (!currentCtx?.hasUI || !currentCtx.ui.setWidget) return
        const lines = formatPiLiveActivityWidget([...liveTools.values()], normalizePlanTodos(latestPlan), turnCwd)
        currentCtx.ui.setWidget('agent-bridge-activity', lines.length > 0 ? lines : undefined)
      }
      const clearLiveWidget = () => {
        if (currentCtx?.hasUI && currentCtx.ui.setWidget) {
          currentCtx.ui.setWidget('agent-bridge-activity', undefined)
        }
      }

      const executePiTurn = (sessionId: string | undefined) =>
        target.runTurn({
          prompt: promptText,
          ...(images.length > 0 ? { images } : {}),
          cwd: turnCwd,
          model: model.id,
          ...(effort ? { effort } : {}),
          ...(provider === 'kiro' && state.kiroAgent ? { agent: state.kiroAgent } : {}),
          ...(sessionId ? { sessionId } : {}),
          permissionMode: state.permissionMode,
          signal: options?.signal,
          onEvent: (event) => {
            if (event.type === 'thought') {
              writer.thinking(event.text)
            } else if (event.type === 'plan') {
              latestPlan = event.entries
              updateLiveWidget()
            } else if (event.type === 'tool_call') {
              liveTools.set(event.toolCallId, {
                id: event.toolCallId,
                normalized: normalizeAcpToolCall(event, turnCwd),
                ...(event.status ? { status: event.status } : {}),
                ...(event.output ? { output: event.output } : {}),
                ...(event.isError ? { isError: true } : {}),
                ...(event.diffs ? { diffs: event.diffs } : {}),
              })
              updateLiveWidget()
            } else if (event.type === 'usage') {
              writer.setUsage(event.usage)
            } else if (event.type === 'text') {
              writer.text(event.text)
            }
          },
          onPermission: createPiPermissionHandler(currentCtx, options?.signal),
        })

      void (async () => {
        try {
          return await executePiTurn(existingSessionId)
        } catch (error) {
          if (existingSessionId && /is not active/i.test((error as Error).message) && !options?.signal?.aborted) {
            if (boundSessions.get(sessionKey) === existingSessionId) boundSessions.delete(sessionKey)
            return await executePiTurn(undefined)
          }
          throw error
        }
      })().then(
          (result) => {
            clearLiveWidget()
            boundSessions.set(sessionKey, result.sessionId)
            writer.setUsage(result.usage)
            if (result.toolCalls.length > 0 || latestPlan.length > 0) {
              const payload = buildPiToolBlockPayload(provider, result.toolCalls, latestPlan, turnCwd)
              pi.sendMessage<PiToolBlockDetails>(
                {
                  customType: PI_TOOL_BLOCK_CUSTOM_TYPE,
                  content: payload.content,
                  display: true,
                  details: payload.details,
                },
                { triggerTurn: false },
              )
            }
            const stop = (result.stopReason || '').toLowerCase()
            if (options?.signal?.aborted || stop === 'cancelled' || stop === 'canceled' || stop === 'abort' || stop === 'aborted') {
              writer.fail(new Error('Turn cancelled.'), true)
              return
            }
            if (stop === 'max_tokens' || stop === 'max_turn_requests' || stop === 'length') {
              writer.done('length')
              return
            }
            writer.done('stop')
          },
          (error: unknown) => {
            clearLiveWidget()
            if (existingSessionId && boundSessions.get(sessionKey) === existingSessionId) {
              boundSessions.delete(sessionKey)
            }
            writer.fail(error, Boolean(options?.signal?.aborted))
          },
        )

      return writer.stream
    }

    const registerAntigravityProvider = () => {
      const models = state.antigravity.map((m) => toPiModel(m, PI_AGY_PROVIDER))
      pi.registerProvider(PI_AGY_PROVIDER, {
        name: 'Antigravity (ACP Isolated)',
        baseUrl: 'acp://agy',
        apiKey: 'acp-cli',
        api: PI_AGY_PROVIDER,
        models,
        refreshModels: async () => {
          const status = await bridge.antigravity.status()
          lastStatus.antigravity = status
          state.antigravity = status.signedIn && status.models ? [...status.models] : []
          saveState(stateFile, state)
          return state.antigravity.map((m) => toPiModel(m, PI_AGY_PROVIDER))
        },
        streamSimple: (model, context, options) => runAcpStream('antigravity', model, context, options),
        oauth: {
          name: 'Google Antigravity CLI (Isolated ACP Profile)',
          isSubscription: true,
          async login(callbacks) {
            const status = await bridge.antigravity.status()
            if (!status.installed) throw new Error(status.issue ?? 'agy CLI is not installed.')
            if (!status.signedIn) {
              const { url } = await bridge.antigravity.loginStart()
              callbacks.onAuth({
                url,
                instructions: `Sign in with Google for the isolated profile (${status.profileDir ?? '~/.agent-bridge/antigravity'}), then paste the authorization code below.`,
              })
              const code = await callbacks.onPrompt({
                message: 'Google Antigravity authorization code (or redirect URL)',
                placeholder: 'Paste authorization code here...',
              })
              const submitted = await bridge.antigravity.loginSubmit(code)
              if (!submitted.ok) throw new Error(submitted.error ?? 'Antigravity sign-in failed.')
            }
            await refreshCatalog(['antigravity'])
            // Store only a non-secret marker in Pi; the real OAuth token stays inside agy's isolated profile.
            return {
              refresh: 'agy-acp-isolated',
              access: 'agy-acp-isolated',
              expires: Number.MAX_SAFE_INTEGER,
            }
          },
          async refreshToken(credentials) {
            return credentials
          },
          getApiKey: () => 'acp-cli',
        },
      })
    }

    const registerKiroProvider = () => {
      const models = state.kiro.map((m) => toPiModel(m, PI_KIRO_PROVIDER))
      pi.registerProvider(PI_KIRO_PROVIDER, {
        name: 'Kiro (ACP v3)',
        baseUrl: 'acp://kiro',
        apiKey: 'acp-cli',
        api: PI_KIRO_PROVIDER,
        models,
        refreshModels: async () => {
          const status = await bridge.kiro.status()
          lastStatus.kiro = status
          state.kiro = status.signedIn && status.models ? [...status.models] : []
          saveState(stateFile, state)
          return state.kiro.map((m) => toPiModel(m, PI_KIRO_PROVIDER))
        },
        streamSimple: (model, context, options) => runAcpStream('kiro', model, context, options),
        oauth: {
          name: 'Kiro CLI (ACP v3)',
          isSubscription: true,
          async login(callbacks) {
            const status = await bridge.kiro.status()
            if (!status.installed) throw new Error(status.issue ?? 'kiro-cli is not installed.')
            if (!status.signedIn) {
              const flow = await bridge.kiro.loginStart()
              if (flow.url && flow.userCode) {
                callbacks.onDeviceCode({
                  verificationUri: flow.url,
                  userCode: flow.userCode,
                  instructions: flow.instructions,
                })
              } else if (flow.url) {
                callbacks.onAuth({ url: flow.url, instructions: flow.instructions })
              }
              const result = await flow.wait
              if (!result.ok) throw new Error(result.error ?? 'Kiro sign-in failed.')
            }
            await refreshCatalog(['kiro'])
            return {
              refresh: 'kiro-acp-cli',
              access: 'kiro-acp-cli',
              expires: Number.MAX_SAFE_INTEGER,
            }
          },
          async refreshToken(credentials) {
            return credentials
          },
          getApiKey: () => 'acp-cli',
        },
      })
    }

    const registerClaudeProvider = () => {
      const models = state.claude.map((m) => toPiModel(m, PI_CLAUDE_PROVIDER))
      pi.registerProvider(PI_CLAUDE_PROVIDER, {
        name: 'Claude Code (CLI)',
        baseUrl: 'cli://claude',
        apiKey: 'claude-cli',
        api: PI_CLAUDE_PROVIDER,
        models,
        refreshModels: async () => {
          const status = await bridge.claude.status()
          lastStatus.claude = status
          state.claude = status.signedIn && status.models ? [...status.models] : []
          saveState(stateFile, state)
          return state.claude.map((m) => toPiModel(m, PI_CLAUDE_PROVIDER))
        },
        streamSimple: (model, context, options) => runAcpStream('claude', model, context, options),
        oauth: {
          name: 'Claude Code CLI (Installed Login)',
          isSubscription: true,
          async login(callbacks) {
            const status = await bridge.claude.status()
            if (!status.installed) throw new Error(status.issue ?? 'claude CLI is not installed.')
            if (!status.signedIn) {
              const flow = await bridge.claude.loginStart()
              if (flow.url) callbacks.onAuth({ url: flow.url, instructions: flow.instructions })
              const result = await flow.wait
              if (!result.ok) throw new Error(result.error ?? 'Claude Code sign-in failed.')
            }
            await refreshCatalog(['claude'])
            return {
              refresh: 'claude-code-cli',
              access: 'claude-code-cli',
              expires: Number.MAX_SAFE_INTEGER,
            }
          },
          async refreshToken(credentials) {
            return credentials
          },
          getApiKey: () => 'claude-cli',
        },
      })
    }

    const registerCodexProvider = () => {
      const models = state.codex.map((m) => toPiModel(m, PI_CODEX_PROVIDER))
      pi.registerProvider(PI_CODEX_PROVIDER, {
        name: 'Codex (App Server)',
        baseUrl: 'cli://codex',
        apiKey: 'codex-cli',
        api: PI_CODEX_PROVIDER,
        models,
        refreshModels: async () => {
          const status = await bridge.codex.status()
          lastStatus.codex = status
          state.codex = status.signedIn && status.models ? [...status.models] : []
          saveState(stateFile, state)
          return state.codex.map((m) => toPiModel(m, PI_CODEX_PROVIDER))
        },
        streamSimple: (model, context, options) => runAcpStream('codex', model, context, options),
        oauth: {
          name: 'Codex CLI (Installed Login / codex-shim)',
          isSubscription: true,
          async login(callbacks) {
            const status = await bridge.codex.status()
            if (!status.installed) throw new Error(status.issue ?? 'codex CLI is not installed.')
            if (!status.signedIn) {
              const flow = await bridge.codex.loginStart()
              if (flow.url && flow.userCode) {
                callbacks.onDeviceCode({
                  verificationUri: flow.url,
                  userCode: flow.userCode,
                  instructions: flow.instructions,
                })
              } else if (flow.url) {
                callbacks.onAuth({ url: flow.url, instructions: flow.instructions })
              }
              const result = await flow.wait
              if (!result.ok) throw new Error(result.error ?? 'Codex sign-in failed.')
            }
            await refreshCatalog(['codex'])
            return {
              refresh: 'codex-app-server',
              access: 'codex-app-server',
              expires: Number.MAX_SAFE_INTEGER,
            }
          },
          async refreshToken(credentials) {
            return credentials
          },
          getApiKey: () => 'codex-cli',
        },
      })
    }

    const refreshCatalog = async (providers: readonly ProviderId[] = ['antigravity', 'kiro', 'claude', 'codex']) => {
      await Promise.all(
        providers.map(async (provider) => {
          if (provider === 'antigravity') {
            const status = await bridge.antigravity.status()
            lastStatus.antigravity = status
            state.antigravity = status.signedIn && status.models ? [...status.models] : []
            registerAntigravityProvider()
          } else if (provider === 'kiro') {
            const status = await bridge.kiro.status()
            lastStatus.kiro = status
            state.kiro = status.signedIn && status.models ? [...status.models] : []
            registerKiroProvider()
          } else if (provider === 'claude') {
            const status = await bridge.claude.status()
            lastStatus.claude = status
            state.claude = status.signedIn && status.models ? [...status.models] : []
            registerClaudeProvider()
          } else {
            const status = await bridge.codex.status()
            lastStatus.codex = status
            state.codex = status.signedIn && status.models ? [...status.models] : []
            registerCodexProvider()
          }
        }),
      )
      saveState(stateFile, state)
    }

    // Register native Pi renderer for ACP tool calls & plans (shell cards, explored groups, diffs, todos).
    pi.registerMessageRenderer?.(PI_TOOL_BLOCK_CUSTOM_TYPE, renderPiToolBlocksMessage)

    // Register all four first-class CLI model providers immediately so cached models show up in /model.
    registerAntigravityProvider()
    registerKiroProvider()
    registerClaudeProvider()
    registerCodexProvider()

    pi.on('session_start', (event, ctx) => {
      currentCtx = ctx
      if (event?.reason === 'new' || event?.reason === 'resume' || event?.reason === 'fork') {
        boundSessions.clear()
      }
      if (extensionOptions.autoProbe !== false) {
        void refreshCatalog().catch(() => undefined)
      }
    })

    // Native Pi UI slash commands (no subagent tools!)
    const handleAgyLogin = (ctx: PiExtensionContext) => {
      currentCtx = ctx
      return runPiAntigravityLogin(bridge.antigravity, ctx, showDirectMessage, openUrl, async () => {
        await refreshCatalog(['antigravity'])
        return state.antigravity.length
      })
    }

    const handleKiroLogin = (args: string, ctx: PiExtensionContext) => {
      currentCtx = ctx
      return runPiKiroLogin(bridge.kiro, ctx, showDirectMessage, openUrl, parseKiroLoginArgs(args), async () => {
        await refreshCatalog(['kiro'])
        return state.kiro.length
      })
    }

    const handleAgyLogout = (ctx: PiExtensionContext) => {
      currentCtx = ctx
      return runPiAntigravityLogout(bridge.antigravity, ctx, showDirectMessage, () => {
        for (const key of [...boundSessions.keys()]) {
          if (key.endsWith(':antigravity')) boundSessions.delete(key)
        }
        state.antigravity = []
        lastStatus.antigravity = {
          provider: 'antigravity',
          installed: true,
          signedIn: false,
          profileDir: bridge.antigravity.profileDir,
        }
        saveState(stateFile, state)
        registerAntigravityProvider()
      })
    }

    const handleKiroLogout = (ctx: PiExtensionContext) => {
      currentCtx = ctx
      return runPiKiroLogout(bridge.kiro, ctx, showDirectMessage, () => {
        for (const key of [...boundSessions.keys()]) {
          if (key.endsWith(':kiro')) boundSessions.delete(key)
        }
        state.kiro = []
        lastStatus.kiro = { provider: 'kiro', installed: true, signedIn: false }
        saveState(stateFile, state)
        registerKiroProvider()
      })
    }

    const handleClaudeLogin = (args: string, ctx: PiExtensionContext) => {
      currentCtx = ctx
      const method = args.includes('--console') ? 'console' : args.includes('--sso') ? 'sso' : undefined
      return runPiClaudeLogin(
        bridge.claude,
        ctx,
        showDirectMessage,
        openUrl,
        method ? { method } : undefined,
        async () => {
          await refreshCatalog(['claude'])
          return state.claude.length
        },
      )
    }

    const handleClaudeLogout = (ctx: PiExtensionContext) => {
      currentCtx = ctx
      return runPiClaudeLogout(bridge.claude, ctx, showDirectMessage, () => {
        for (const key of [...boundSessions.keys()]) {
          if (key.endsWith(':claude')) boundSessions.delete(key)
        }
        state.claude = []
        lastStatus.claude = { provider: 'claude', installed: true, signedIn: false }
        saveState(stateFile, state)
        registerClaudeProvider()
      })
    }

    const handleCodexLogin = (args: string, ctx: PiExtensionContext) => {
      currentCtx = ctx
      const deviceAuth = args.includes('--device-auth')
      return runPiCodexLogin(
        bridge.codex,
        ctx,
        showDirectMessage,
        openUrl,
        deviceAuth ? { deviceAuth: true } : undefined,
        async () => {
          await refreshCatalog(['codex'])
          return state.codex.length
        },
      )
    }

    const handleCodexLogout = (ctx: PiExtensionContext) => {
      currentCtx = ctx
      return runPiCodexLogout(bridge.codex, ctx, showDirectMessage, () => {
        for (const key of [...boundSessions.keys()]) {
          if (key.endsWith(':codex')) boundSessions.delete(key)
        }
        state.codex = []
        lastStatus.codex = { provider: 'codex', installed: true, signedIn: false }
        saveState(stateFile, state)
        registerCodexProvider()
      })
    }

    const handleControlPanel = (ctx: PiExtensionContext) => {
      currentCtx = ctx
      return openPiControlPanel(ctx, showDirectMessage, {
        getSummary: async () => {
          await refreshCatalog()
          const agy = lastStatus.antigravity
          const kiro = lastStatus.kiro
          const claude = lastStatus.claude
          const codex = lastStatus.codex
          return {
            agyLine: !agy?.installed
              ? 'not installed'
              : agy.signedIn
                ? `signed in · ${state.antigravity.length} models`
                : 'signed out (isolated)',
            kiroLine: !kiro?.installed
              ? 'not installed'
              : kiro.signedIn
                ? `signed in (${kiro.account ?? 'kiro-cli'}) · ${state.kiro.length} models`
                : 'signed out',
            claudeLine: !claude?.installed
              ? 'not installed'
              : claude.signedIn
                ? `signed in (${claude.account ?? 'claude'}) · ${state.claude.length} models`
                : 'signed out',
            codexLine: !codex?.installed
              ? 'not installed'
              : codex.signedIn
                ? `ready (${codex.account ?? 'codex'}) · ${state.codex.length} models`
                : 'signed out',
            agySignedIn: Boolean(agy?.signedIn),
            kiroSignedIn: Boolean(kiro?.signedIn),
            claudeSignedIn: Boolean(claude?.signedIn),
            codexSignedIn: Boolean(codex?.signedIn),
            permissionMode: state.permissionMode,
            kiroAgent: state.kiroAgent ?? 'default',
            kiroAgents: (kiro?.agents ?? []).map((a) => a.id),
            activeSessions:
              bridge.antigravity.listSessions().length +
              bridge.kiro.listSessions().length +
              bridge.claude.listSessions().length +
              bridge.codex.listSessions().length,
          }
        },
        agyLogin: () => handleAgyLogin(ctx),
        agyLogout: () => handleAgyLogout(ctx),
        kiroLogin: () => handleKiroLogin('', ctx),
        kiroLogout: () => handleKiroLogout(ctx),
        claudeLogin: () => handleClaudeLogin('', ctx),
        claudeLogout: () => handleClaudeLogout(ctx),
        codexLogin: () => handleCodexLogin('', ctx),
        codexLogout: () => handleCodexLogout(ctx),
        refresh: async () => {
          await refreshCatalog()
          ctx.ui.notify(
            `Refreshed models — agy-acp: ${state.antigravity.length}, kiro-acp: ${state.kiro.length}, claude-acp: ${state.claude.length}, codex-acp: ${state.codex.length}`,
            'info',
          )
        },
        setMode: async (mode) => {
          state.permissionMode = mode
          saveState(stateFile, state)
          ctx.ui.notify(`Agent Bridge permission mode set to ${mode}.`, 'info')
        },
        setKiroAgent: async (agent) => {
          state.kiroAgent = agent || undefined
          saveState(stateFile, state)
          ctx.ui.notify(`Kiro ACP agent set to ${state.kiroAgent ?? 'default'}.`, 'info')
        },
        closeSessions: async () => {
          await bridge.closeAll()
          boundSessions.clear()
          ctx.ui.notify('Closed all warm Antigravity, Kiro, Claude Code, and Codex sessions.', 'info')
        },
      })
    }

    pi.registerCommand('agy-login', {
      description: 'Sign in to Google Antigravity CLI (isolated profile) and load agy-acp models',
      handler: (_args, ctx) => handleAgyLogin(ctx),
    })

    pi.registerCommand('agy-logout', {
      description: 'Disconnect isolated Google Antigravity ACP account (leaves main agy CLI untouched)',
      handler: (_args, ctx) => handleAgyLogout(ctx),
    })

    pi.registerCommand('kiro-login', {
      description: 'Check or sign in to Kiro CLI and load kiro-acp models',
      handler: (args, ctx) => handleKiroLogin(args, ctx),
    })

    pi.registerCommand('kiro-logout', {
      description: 'Disconnect Kiro CLI account (`kiro-cli logout`) and unload kiro-acp models',
      handler: (_args, ctx) => handleKiroLogout(ctx),
    })

    pi.registerCommand('claude-login', {
      description: 'Check or sign in to Claude Code CLI and load claude-acp models',
      handler: (args, ctx) => handleClaudeLogin(args, ctx),
    })

    pi.registerCommand('claude-logout', {
      description: 'Disconnect Claude Code CLI account (`claude auth logout`) and unload claude-acp models',
      handler: (_args, ctx) => handleClaudeLogout(ctx),
    })

    pi.registerCommand('codex-login', {
      description: 'Check or sign in to Codex CLI (codex-shim / OpenAI) and load codex-acp models',
      handler: (args, ctx) => handleCodexLogin(args, ctx),
    })

    pi.registerCommand('codex-logout', {
      description: 'Disconnect Codex CLI account (`codex logout`) and unload codex-acp models',
      handler: (_args, ctx) => handleCodexLogout(ctx),
    })

    pi.registerCommand('agent-bridge', {
      description: 'Open Antigravity, Kiro, Claude Code & Codex control panel (sign-in, models, permissions)',
      handler: (_args, ctx) => handleControlPanel(ctx),
    })

    pi.registerCommand('agy', {
      description: 'Open Agent Bridge control panel for Antigravity, Kiro, Claude Code & Codex',
      handler: (_args, ctx) => handleControlPanel(ctx),
    })

    pi.registerCommand('kiro', {
      description: 'Open Agent Bridge control panel for Antigravity, Kiro, Claude Code & Codex',
      handler: (_args, ctx) => handleControlPanel(ctx),
    })

    pi.registerCommand('claude', {
      description: 'Open Agent Bridge control panel for Antigravity, Kiro, Claude Code & Codex',
      handler: (_args, ctx) => handleControlPanel(ctx),
    })

    pi.registerCommand('codex', {
      description: 'Open Agent Bridge control panel for Antigravity, Kiro, Claude Code & Codex',
      handler: (_args, ctx) => handleControlPanel(ctx),
    })

    // Ensure no orphan `agy` or `kiro-cli` processes survive Pi exit or reload.
    pi.on('session_shutdown', async () => {
      boundSessions.clear()
      await bridge.closeAll()
    })
  }
}

export default createPiExtension()
