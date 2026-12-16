import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { BRIDGE_VERSION, createAgentBridge, type AgentBridgeOptions } from '../core/bridge.ts'
import { bridgeHomeDir, openInBrowser } from '../core/profile.ts'
import { isPermissionMode, type ModelOption, type PermissionMode, type ProviderId, type ProviderStatus } from '../core/types.ts'
import {
  createPiPermissionHandler,
  openPiControlPanel,
  runPiAntigravityLogin,
  runPiAntigravityLogout,
  runPiKiroLogin,
  runPiKiroLogout,
} from './bridge-ui.ts'
import { extractLatestPiUserPrompt, PiEventWriter } from './stream.ts'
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

export interface PiBridgeExtensionOptions extends AgentBridgeOptions {
  openBrowser?: (url: string) => Promise<void>
  /** Path to cached model catalog & preferences. Defaults to `~/.agent-bridge/pi-state.json`. */
  stateFile?: string
  /** Disable background startup probe (useful in deterministic unit tests). */
  autoProbe?: boolean
}

interface PersistedState {
  antigravity: ModelOption[]
  kiro: ModelOption[]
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
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: option.contextWindow ?? 200_000,
    maxTokens: 32_000,
  }
}

function formatPiToolSummary(event: {
  title: string
  status?: string
  input?: Record<string, unknown>
  output?: string
  locations?: readonly string[]
}): string {
  const status = event.status ? ` (${event.status})` : ''
  const target = event.locations?.[0] ?? (typeof event.input?.path === 'string' ? event.input.path : undefined)
  const cmd = typeof event.input?.command === 'string'
    ? event.input.command
    : typeof event.input?.CommandLine === 'string'
      ? event.input.CommandLine
      : undefined
  const detail = cmd ? ` — \`${cmd.slice(0, 120)}\`` : target ? ` — ${target}` : ''
  const output = event.output?.trim()
  const snippet = output ? `\n${output.slice(0, 1_500)}${output.length > 1_500 ? '\n…' : ''}` : ''
  return `\n[Tool] ${event.title}${detail}${status}${snippet}\n`
}

function loadState(file: string): PersistedState {
  try {
    if (!existsSync(file)) return { antigravity: [], kiro: [], permissionMode: 'supervised' }
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<PersistedState>
    return {
      antigravity: Array.isArray(parsed.antigravity) ? parsed.antigravity : [],
      kiro: Array.isArray(parsed.kiro) ? parsed.kiro : [],
      permissionMode: isPermissionMode(parsed.permissionMode) ? parsed.permissionMode : 'supervised',
      ...(typeof parsed.kiroAgent === 'string' && parsed.kiroAgent ? { kiroAgent: parsed.kiroAgent } : {}),
    }
  } catch {
    return { antigravity: [], kiro: [], permissionMode: 'supervised' }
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
    const lastStatus: { antigravity?: ProviderStatus; kiro?: ProviderStatus } = {}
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
      const promptText = extractLatestPiUserPrompt(context)
      if (!promptText) {
        writer.fail(new Error('No user prompt provided.'))
        return writer.stream
      }

      const target = provider === 'antigravity' ? bridge.antigravity : bridge.kiro
      const sessionKey = `${options?.sessionId ?? 'default'}:${provider}`
      const existingSessionId = boundSessions.get(sessionKey)
      const seenTools = new Set<string>()
      const effort = resolveEffortForPiModel(model, options?.reasoning)

      void target
        .runTurn({
          prompt: promptText,
          cwd: currentCtx?.cwd || process.cwd(),
          model: model.id,
          ...(effort ? { effort } : {}),
          ...(provider === 'kiro' && state.kiroAgent ? { agent: state.kiroAgent } : {}),
          ...(existingSessionId ? { sessionId: existingSessionId } : {}),
          permissionMode: state.permissionMode,
          signal: options?.signal,
          onEvent: (event) => {
            if (event.type === 'thought') {
              writer.thinking(event.text)
            } else if (event.type === 'plan') {
              const lines = event.entries.map((entry) => `- [${entry.status}] ${entry.content}`)
              writer.thinking(`\n[Plan]\n${lines.join('\n')}\n`)
            } else if (event.type === 'tool_call') {
              const key = `${event.toolCallId}:${event.status ?? ''}:${event.output?.length ?? 0}`
              if (seenTools.has(key)) return
              seenTools.add(key)
              writer.thinking(formatPiToolSummary(event))
            } else if (event.type === 'usage') {
              writer.setUsage(event.usage)
            } else if (event.type === 'text') {
              writer.text(event.text)
            }
          },
          onPermission: createPiPermissionHandler(currentCtx, options?.signal),
        })
        .then(
          (result) => {
            boundSessions.set(sessionKey, result.sessionId)
            writer.setUsage(result.usage)
            writer.done('stop')
          },
          (error: unknown) => {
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

    const refreshCatalog = async (providers: readonly ProviderId[] = ['antigravity', 'kiro']) => {
      await Promise.all(
        providers.map(async (provider) => {
          if (provider === 'antigravity') {
            const status = await bridge.antigravity.status()
            lastStatus.antigravity = status
            state.antigravity = status.signedIn && status.models ? [...status.models] : []
            registerAntigravityProvider()
          } else {
            const status = await bridge.kiro.status()
            lastStatus.kiro = status
            state.kiro = status.signedIn && status.models ? [...status.models] : []
            registerKiroProvider()
          }
        }),
      )
      saveState(stateFile, state)
    }

    // Register both first-class ACP model providers immediately so cached models show up in /model.
    registerAntigravityProvider()
    registerKiroProvider()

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

    const handleControlPanel = (ctx: PiExtensionContext) => {
      currentCtx = ctx
      return openPiControlPanel(ctx, showDirectMessage, {
        getSummary: async () => {
          await refreshCatalog()
          const agy = lastStatus.antigravity
          const kiro = lastStatus.kiro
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
            agySignedIn: Boolean(agy?.signedIn),
            kiroSignedIn: Boolean(kiro?.signedIn),
            permissionMode: state.permissionMode,
            kiroAgent: state.kiroAgent ?? 'default',
            kiroAgents: (kiro?.agents ?? []).map((a) => a.id),
            activeSessions: bridge.antigravity.listSessions().length + bridge.kiro.listSessions().length,
          }
        },
        agyLogin: () => handleAgyLogin(ctx),
        agyLogout: () => handleAgyLogout(ctx),
        kiroLogin: () => handleKiroLogin('', ctx),
        kiroLogout: () => handleKiroLogout(ctx),
        refresh: async () => {
          await refreshCatalog()
          ctx.ui.notify(
            `Refreshed models — agy-acp: ${state.antigravity.length}, kiro-acp: ${state.kiro.length}`,
            'info',
          )
        },
        setMode: async (mode) => {
          state.permissionMode = mode
          saveState(stateFile, state)
          ctx.ui.notify(`ACP permission mode set to ${mode}.`, 'info')
        },
        setKiroAgent: async (agent) => {
          state.kiroAgent = agent || undefined
          saveState(stateFile, state)
          ctx.ui.notify(`Kiro ACP agent set to ${state.kiroAgent ?? 'default'}.`, 'info')
        },
        closeSessions: async () => {
          await bridge.closeAll()
          boundSessions.clear()
          ctx.ui.notify('Closed all warm Antigravity and Kiro ACP sessions.', 'info')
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

    pi.registerCommand('agent-bridge', {
      description: 'Open Antigravity & Kiro ACP control panel (sign-in, models, permissions)',
      handler: (_args, ctx) => handleControlPanel(ctx),
    })

    pi.registerCommand('agy', {
      description: 'Open Agent Bridge control panel for Antigravity & Kiro ACP',
      handler: (_args, ctx) => handleControlPanel(ctx),
    })

    pi.registerCommand('kiro', {
      description: 'Open Agent Bridge control panel for Antigravity & Kiro ACP',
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
