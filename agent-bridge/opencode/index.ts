import { Model, Plugin, Provider } from '@opencode/plugin'
import { BRIDGE_VERSION, createAgentBridge, type AgentBridgeOptions } from '../core/bridge.ts'
import { openInBrowser } from '../core/profile.ts'
import type { ClaudeLoginFlow, ClaudeLoginMethod } from '../core/providers/claude.ts'
import type { CodexLoginFlow } from '../core/providers/codex.ts'
import type { KiroLoginFlow } from '../core/providers/kiro.ts'
import {
  isPermissionMode,
  type ModelOption,
  type PermissionMode,
  type ProviderId,
  type ProviderStatus,
  type TurnResult,
} from '../core/types.ts'
import { createOpenCodePermissionHandler, type OpenCodePermissionBridgeHost } from './bridge-ui.ts'
import {
  createAcpLanguageModel,
  HEADER_AGENT_ID,
  HEADER_REQUEST_KIND,
  HEADER_SESSION_ID,
  type AcpLanguageModelRunner,
} from './language-model.ts'
import { AgentBridgeRpc } from './rpc.ts'

export const AGY_PROVIDER_ID = 'agy-acp'
export const KIRO_PROVIDER_ID = 'kiro-acp'
export const CLAUDE_PROVIDER_ID = 'claude-acp'
export const CODEX_PROVIDER_ID = 'codex-acp'
export const AGY_SDK_PACKAGE = '@agent-bridge/agy-acp'
export const KIRO_SDK_PACKAGE = '@agent-bridge/kiro-acp'
export const CLAUDE_SDK_PACKAGE = '@agent-bridge/claude-acp'
export const CODEX_SDK_PACKAGE = '@agent-bridge/codex-acp'

const STORAGE_CATALOG_KEY = 'agent-bridge:catalog'
const STORAGE_PREFS_KEY = 'agent-bridge:prefs'

interface SavedCatalog {
  antigravity: ModelOption[]
  kiro: ModelOption[]
  claude: ModelOption[]
  codex: ModelOption[]
}

interface SavedPrefs {
  permissionMode: PermissionMode
  kiroAgent?: string
}

export interface OpenCodeBridgePluginOptions extends AgentBridgeOptions {
  openBrowser?: (url: string) => Promise<void>
  /** Disable background startup probe (useful in deterministic unit tests). */
  autoProbe?: boolean
}

function toOpenCodeModel(providerId: string, option: ModelOption): Model.Info {
  const pid = Provider.ID.make(providerId)
  const mid = Model.ID.make(option.id)
  const base = Model.Info.default(pid, mid)
  const levels = option.effortLevels ?? []
  const variants = levels.map((level) => ({
    id: Model.VariantID.make(level),
    settings: { effort: level },
  }))
  return {
    ...base,
    name: option.name || option.id,
    capabilities: { tools: true, input: option.input ? [...option.input] : ['text'], output: ['text'] },
    variants,
    cost: [],
    limit: { context: option.contextWindow ?? 200_000, output: option.maxOutputTokens ?? 32_000 },
  }
}

export function createOpenCodePlugin(pluginOptions: OpenCodeBridgePluginOptions = {}) {
  return Plugin.define({
    id: 'agent-bridge',
    async setup(ctx: Plugin.Context) {
      const bridge = createAgentBridge({
        clientInfo: { name: 'claude-mods-agent-bridge', version: BRIDGE_VERSION },
        ...pluginOptions,
      })
      const openUrl = pluginOptions.openBrowser ?? openInBrowser
      const defaultCwd = () => String(ctx.location.directory || process.cwd())

      // Restore cached models & preferences so `/models` populates immediately without blocking startup.
      const savedCatalog = (await ctx.storage?.get(STORAGE_CATALOG_KEY).catch(() => undefined)) as
        | Partial<SavedCatalog>
        | undefined
      const catalog: SavedCatalog = {
        antigravity: Array.isArray(savedCatalog?.antigravity) ? savedCatalog.antigravity : [],
        kiro: Array.isArray(savedCatalog?.kiro) ? savedCatalog.kiro : [],
        claude: Array.isArray(savedCatalog?.claude) ? savedCatalog.claude : [],
        codex: Array.isArray(savedCatalog?.codex) ? savedCatalog.codex : [],
      }

      const savedPrefs = (await ctx.storage?.get(STORAGE_PREFS_KEY).catch(() => undefined)) as Partial<SavedPrefs> | undefined
      const prefs: SavedPrefs = {
        // Default to OpenCode's own agent permissions (Build / Plan / opencode.json rules).
        permissionMode: isPermissionMode(savedPrefs?.permissionMode) ? savedPrefs.permissionMode : 'host',
        ...(typeof savedPrefs?.kiroAgent === 'string' && savedPrefs.kiroAgent ? { kiroAgent: savedPrefs.kiroAgent } : {}),
      }

      const lastStatus: {
        antigravity?: ProviderStatus
        kiro?: ProviderStatus
        claude?: ProviderStatus
        codex?: ProviderStatus
      } = {}
      let activeKiroLogin: KiroLoginFlow | undefined
      let activeClaudeLogin: ClaudeLoginFlow | undefined
      let activeCodexLogin: CodexLoginFlow | undefined

      // Maps OpenCode session ID -> warm ACP bridge session ID per provider.
      const boundSessions = new Map<string, string>()
      const bindingKey = (openCodeSessionId: string, provider: ProviderId) => `${openCodeSessionId}:${provider}`

      const persistCatalog = async () => {
        await ctx.storage?.set(STORAGE_CATALOG_KEY, JSON.parse(JSON.stringify(catalog))).catch(() => undefined)
      }
      const persistPrefs = async () => {
        await ctx.storage?.set(STORAGE_PREFS_KEY, JSON.parse(JSON.stringify(prefs))).catch(() => undefined)
      }

      const providerTarget = (provider: ProviderId) =>
        provider === 'antigravity'
          ? bridge.antigravity
          : provider === 'kiro'
            ? bridge.kiro
            : provider === 'claude'
              ? bridge.claude
              : bridge.codex

      const refreshCatalog = async (providers: readonly ProviderId[] = ['antigravity', 'kiro', 'claude', 'codex']) => {
        let changed = false
        await Promise.all(
          providers.map(async (provider) => {
            const status = await providerTarget(provider).status()
            lastStatus[provider] = status
            const nextModels = status.signedIn && status.models ? [...status.models] : []
            if (JSON.stringify(catalog[provider]) !== JSON.stringify(nextModels)) {
              catalog[provider] = nextModels
              changed = true
            }
          }),
        )
        if (changed) {
          await persistCatalog()
          await ctx.provider.reload()
        }
      }

      // Register Antigravity (isolated ACP), Kiro (ACP v3), and Claude Code (stream-json CLI) as first-class providers.
      await ctx.provider.transform((editor) => {
        if (catalog.antigravity.length > 0) {
          editor.add({
            info: {
              id: Provider.ID.make(AGY_PROVIDER_ID),
              name: 'Antigravity (ACP Isolated)',
              activation: 'enabled',
              package: `aisdk:${AGY_SDK_PACKAGE}`,
            },
            models: catalog.antigravity.map((model) => toOpenCodeModel(AGY_PROVIDER_ID, model)),
          })
        }
        if (catalog.kiro.length > 0) {
          editor.add({
            info: {
              id: Provider.ID.make(KIRO_PROVIDER_ID),
              name: 'Kiro (ACP v3)',
              activation: 'enabled',
              package: `aisdk:${KIRO_SDK_PACKAGE}`,
            },
            models: catalog.kiro.map((model) => toOpenCodeModel(KIRO_PROVIDER_ID, model)),
          })
        }
        if (catalog.claude.length > 0) {
          editor.add({
            info: {
              id: Provider.ID.make(CLAUDE_PROVIDER_ID),
              name: 'Claude Code (CLI)',
              activation: 'enabled',
              package: `aisdk:${CLAUDE_SDK_PACKAGE}`,
            },
            models: catalog.claude.map((model) => toOpenCodeModel(CLAUDE_PROVIDER_ID, model)),
          })
        }
        if (catalog.codex.length > 0) {
          editor.add({
            info: {
              id: Provider.ID.make(CODEX_PROVIDER_ID),
              name: 'Codex (App Server)',
              activation: 'enabled',
              package: `aisdk:${CODEX_SDK_PACKAGE}`,
            },
            models: catalog.codex.map((model) => toOpenCodeModel(CODEX_PROVIDER_ID, model)),
          })
        }
      })

      type SessionID = Parameters<Plugin.Context['session']['form']['create']>[0]['sessionID']

      const makePermissionHost = (sessionID: SessionID | undefined): OpenCodePermissionBridgeHost => ({
        ...(sessionID
          ? {
              assertPermission: async ({ action, resources, metadata }) => {
                await ctx.permission.assert({
                  sessionID,
                  action,
                  resources,
                  ...(metadata ? { metadata } : {}),
                })
              },
            }
          : {}),
        createChoiceForm: async ({ title, description, options }) => {
          if (!sessionID) throw new Error('No OpenCode session attached for interactive form.')
          const form = await ctx.session.form.create({
            sessionID,
            title,
            fields: [
              {
                key: 'choice',
                type: 'string',
                title: 'Decision',
                description,
                required: true,
                options,
              },
            ],
          })
          return form.id
        },
        getFormState: async (formID) => {
          if (!sessionID) return { cancelled: true }
          const { state } = await ctx.session.form.get({ sessionID, formID })
          if (state.status === 'answered') return { choice: String(state.answer.choice ?? '') }
          if (state.status === 'cancelled') return { cancelled: true }
          return 'pending'
        },
        cancelForm: async (formID, message) => {
          if (!sessionID) return
          await ctx.session.form.cancel({ sessionID, formID, message })
        },
      })

      const runner: AcpLanguageModelRunner = {
        async run({
          provider,
          modelId,
          prompt,
          coldPrompt,
          images,
          effort,
          openCodeSessionId,
          openCodeAgentId,
          kind,
          signal,
          onEvent,
        }) {
          const target = providerTarget(provider)
          const isPrimary = kind === 'primary' && Boolean(openCodeSessionId)
          const key = isPrimary && openCodeSessionId ? bindingKey(openCodeSessionId, provider) : undefined
          const existingSessionId = key ? boundSessions.get(key) : undefined
          const normalizedAgent = (openCodeAgentId ?? '').trim().toLowerCase()
          const isReadOnlyHostAgent = normalizedAgent === 'plan' || normalizedAgent === 'explore'
          const permissionMode: PermissionMode = !isPrimary
            ? 'read-only'
            : prefs.permissionMode === 'host' && isReadOnlyHostAgent
              ? 'read-only'
              : prefs.permissionMode
          const typedSessionId = openCodeSessionId as SessionID | undefined
          const delegateHostPermissions = isPrimary && permissionMode === 'host' && Boolean(typedSessionId)
          const permissionHandler = createOpenCodePermissionHandler(makePermissionHost(typedSessionId), { signal })

          const executeTurn = (sessionId: string | undefined) =>
            target.runTurn({
              prompt: !sessionId && coldPrompt ? coldPrompt : prompt,
              ...(images && images.length > 0 ? { images } : {}),
              cwd: defaultCwd(),
              model: modelId,
              ...(effort ? { effort } : {}),
              ...(provider === 'kiro' && prefs.kiroAgent ? { agent: prefs.kiroAgent } : {}),
              ...(sessionId ? { sessionId } : {}),
              permissionMode,
              ...(delegateHostPermissions ? { delegateHostPermissions: true } : {}),
              signal,
              onEvent,
              onPermission: permissionHandler,
            })

          try {
            let result: TurnResult
            try {
              result = await executeTurn(existingSessionId)
            } catch (error) {
              // Transparently recover if a warm session expired/exited between turns.
              if (existingSessionId && /is not active/i.test((error as Error).message) && !signal.aborted) {
                if (key && boundSessions.get(key) === existingSessionId) boundSessions.delete(key)
                result = await executeTurn(undefined)
              } else {
                throw error
              }
            }
            if (key) {
              boundSessions.set(key, result.sessionId)
            } else {
              // Utility calls (e.g. title generation) close immediately so they do not linger.
              await target.closeSession(result.sessionId).catch(() => undefined)
            }
            return result
          } catch (error) {
            if (key && existingSessionId && boundSessions.get(key) === existingSessionId) {
              boundSessions.delete(key)
            }
            throw error
          }
        },
      }

      const matchesPackage = (actual: string, expected: string) =>
        actual === expected || actual === `aisdk:${expected}`

      await ctx.aisdk.hook('sdk', (event) => {
        if (matchesPackage(event.package, AGY_SDK_PACKAGE)) {
          event.sdk = {
            languageModel: (modelId: string) =>
              createAcpLanguageModel({
                providerId: AGY_PROVIDER_ID,
                provider: 'antigravity',
                modelId,
                runner,
                cwd: defaultCwd(),
              }),
          }
        } else if (matchesPackage(event.package, KIRO_SDK_PACKAGE)) {
          event.sdk = {
            languageModel: (modelId: string) =>
              createAcpLanguageModel({
                providerId: KIRO_PROVIDER_ID,
                provider: 'kiro',
                modelId,
                runner,
                cwd: defaultCwd(),
              }),
          }
        } else if (matchesPackage(event.package, CLAUDE_SDK_PACKAGE)) {
          event.sdk = {
            languageModel: (modelId: string) =>
              createAcpLanguageModel({
                providerId: CLAUDE_PROVIDER_ID,
                provider: 'claude',
                modelId,
                runner,
                cwd: defaultCwd(),
              }),
          }
        } else if (matchesPackage(event.package, CODEX_SDK_PACKAGE)) {
          event.sdk = {
            languageModel: (modelId: string) =>
              createAcpLanguageModel({
                providerId: CODEX_PROVIDER_ID,
                provider: 'codex',
                modelId,
                runner,
                cwd: defaultCwd(),
              }),
          }
        }
      })

      await ctx.aisdk.hook('language', (event) => {
        const providerId = String(event.model.providerID)
        if (providerId === AGY_PROVIDER_ID) {
          event.language = createAcpLanguageModel({
            providerId: AGY_PROVIDER_ID,
            provider: 'antigravity',
            modelId: String(event.model.modelID),
            runner,
            cwd: defaultCwd(),
          })
        } else if (providerId === KIRO_PROVIDER_ID) {
          event.language = createAcpLanguageModel({
            providerId: KIRO_PROVIDER_ID,
            provider: 'kiro',
            modelId: String(event.model.modelID),
            runner,
            cwd: defaultCwd(),
          })
        } else if (providerId === CLAUDE_PROVIDER_ID) {
          event.language = createAcpLanguageModel({
            providerId: CLAUDE_PROVIDER_ID,
            provider: 'claude',
            modelId: String(event.model.modelID),
            runner,
            cwd: defaultCwd(),
          })
        } else if (providerId === CODEX_PROVIDER_ID) {
          event.language = createAcpLanguageModel({
            providerId: CODEX_PROVIDER_ID,
            provider: 'codex',
            modelId: String(event.model.modelID),
            runner,
            cwd: defaultCwd(),
          })
        }
      })

      // Stamp the OpenCode session ID, active agent (Build/Plan), and request kind onto model requests.
      for (const providerID of [
        Provider.ID.make(AGY_PROVIDER_ID),
        Provider.ID.make(KIRO_PROVIDER_ID),
        Provider.ID.make(CLAUDE_PROVIDER_ID),
        Provider.ID.make(CODEX_PROVIDER_ID),
      ]) {
        await ctx.session.hook(
          'model.request',
          (event) => {
            event.headers[HEADER_SESSION_ID] = String(event.sessionID)
            event.headers[HEADER_REQUEST_KIND] = event.kind
            if (event.agent) event.headers[HEADER_AGENT_ID] = String(event.agent)
          },
          { providerID },
        )
        // ACP already handles its own execution; blind retries would replay side effects.
        await ctx.session.hook(
          'retry',
          (event) => {
            event.decision = { retry: false }
          },
          { providerID },
        )
      }

      // Expose RPC methods so `opencode/tui.ts` renders native OpenCode TUI dialogs for login & settings.
      const buildSnapshot = () => ({
        antigravity: lastStatus.antigravity ?? {
          provider: 'antigravity',
          installed: true,
          signedIn: catalog.antigravity.length > 0,
          profileDir: bridge.antigravity.profileDir,
          models: catalog.antigravity,
        },
        kiro: lastStatus.kiro ?? {
          provider: 'kiro',
          installed: true,
          signedIn: catalog.kiro.length > 0,
          models: catalog.kiro,
        },
        claude: lastStatus.claude ?? {
          provider: 'claude',
          installed: true,
          signedIn: catalog.claude.length > 0,
          models: catalog.claude,
        },
        codex: lastStatus.codex ?? {
          provider: 'codex',
          installed: true,
          signedIn: catalog.codex.length > 0,
          models: catalog.codex,
        },
        permissionMode: prefs.permissionMode,
        ...(prefs.kiroAgent ? { kiroAgent: prefs.kiroAgent } : {}),
        sessions: [
          ...bridge.antigravity.listSessions(),
          ...bridge.kiro.listSessions(),
          ...bridge.claude.listSessions(),
          ...bridge.codex.listSessions(),
        ],
      })

      const rpcRegistration = await ctx.rpc.register(AgentBridgeRpc, {
        status: async () => {
          await refreshCatalog()
          return buildSnapshot()
        },
        refresh: async () => {
          await refreshCatalog()
          return buildSnapshot()
        },
        agyLoginStart: async () => {
          const status = await bridge.antigravity.status()
          lastStatus.antigravity = status
          if (!status.installed) {
            return { ok: false, profileDir: status.profileDir, error: status.issue ?? 'agy CLI is not installed.' }
          }
          if (status.signedIn) {
            await refreshCatalog(['antigravity'])
            return {
              ok: true,
              alreadySignedIn: true,
              profileDir: status.profileDir,
              modelsCount: catalog.antigravity.length,
            }
          }
          try {
            const { url } = await bridge.antigravity.loginStart()
            await openUrl(url).catch(() => undefined)
            return { ok: true, alreadySignedIn: false, url, profileDir: status.profileDir }
          } catch (error) {
            return { ok: false, profileDir: status.profileDir, error: (error as Error).message }
          }
        },
        agyLoginSubmit: async (raw) => {
          const code = String((raw as { code?: unknown }).code ?? '')
          const result = await bridge.antigravity.loginSubmit(code)
          if (!result.ok) return { ok: false, error: result.error ?? 'Sign-in failed.' }
          await refreshCatalog(['antigravity'])
          return { ok: true, modelsCount: catalog.antigravity.length }
        },
        agyLoginCancel: async () => {
          await bridge.antigravity.resetLogin()
          return { ok: true }
        },
        agyLogout: async () => {
          const result = await bridge.antigravity.logout()
          for (const key of [...boundSessions.keys()]) {
            if (key.endsWith(':antigravity')) boundSessions.delete(key)
          }
          if (!result.ok) return { ok: false, error: result.error ?? 'Could not disconnect Antigravity.' }
          catalog.antigravity = []
          lastStatus.antigravity = {
            provider: 'antigravity',
            installed: true,
            signedIn: false,
            profileDir: bridge.antigravity.profileDir,
          }
          await persistCatalog()
          await ctx.provider.reload()
          return { ok: true, profileDir: bridge.antigravity.profileDir }
        },
        kiroLoginStart: async (raw) => {
          const args = (raw ?? {}) as { social?: 'google' | 'github'; license?: 'free' | 'pro' }
          const status = await bridge.kiro.status()
          lastStatus.kiro = status
          if (!status.installed) {
            return { ok: false, error: status.issue ?? 'kiro-cli is not installed.' }
          }
          if (status.signedIn) {
            await refreshCatalog(['kiro'])
            return {
              ok: true,
              alreadySignedIn: true,
              account: status.account,
              modelsCount: catalog.kiro.length,
            }
          }
          try {
            const flow = await bridge.kiro.loginStart(args)
            activeKiroLogin = flow
            if (flow.url) await openUrl(flow.url).catch(() => undefined)
            return {
              ok: true,
              alreadySignedIn: false,
              ...(flow.url ? { url: flow.url } : {}),
              ...(flow.userCode ? { userCode: flow.userCode } : {}),
              instructions: flow.instructions,
            }
          } catch (error) {
            return { ok: false, error: (error as Error).message }
          }
        },
        kiroLoginWait: async () => {
          const flow = activeKiroLogin
          activeKiroLogin = undefined
          if (!flow) return { ok: false, error: 'No Kiro sign-in is currently in progress.' }
          const result = await flow.wait
          if (!result.ok) return { ok: false, error: result.error ?? 'Kiro sign-in failed.' }
          await refreshCatalog(['kiro'])
          return { ok: true, modelsCount: catalog.kiro.length }
        },
        kiroLoginCancel: async () => {
          activeKiroLogin = undefined
          await bridge.kiro.resetLogin()
          return { ok: true }
        },
        kiroLogout: async () => {
          activeKiroLogin = undefined
          const result = await bridge.kiro.logout()
          for (const key of [...boundSessions.keys()]) {
            if (key.endsWith(':kiro')) boundSessions.delete(key)
          }
          if (!result.ok) return { ok: false, error: result.error ?? 'Could not disconnect Kiro.' }
          catalog.kiro = []
          lastStatus.kiro = {
            provider: 'kiro',
            installed: true,
            signedIn: false,
          }
          await persistCatalog()
          await ctx.provider.reload()
          return { ok: true }
        },
        claudeLoginStart: async (raw) => {
          const args = (raw ?? {}) as { method?: ClaudeLoginMethod }
          const status = await bridge.claude.status()
          lastStatus.claude = status
          if (!status.installed) {
            return { ok: false, error: status.issue ?? 'claude CLI is not installed.' }
          }
          if (status.signedIn) {
            await refreshCatalog(['claude'])
            return {
              ok: true,
              alreadySignedIn: true,
              account: status.account,
              modelsCount: catalog.claude.length,
            }
          }
          try {
            const flow = await bridge.claude.loginStart(args)
            activeClaudeLogin = flow
            if (flow.url) await openUrl(flow.url).catch(() => undefined)
            return {
              ok: true,
              alreadySignedIn: false,
              ...(flow.url ? { url: flow.url } : {}),
              instructions: flow.instructions,
            }
          } catch (error) {
            return { ok: false, error: (error as Error).message }
          }
        },
        claudeLoginWait: async () => {
          const flow = activeClaudeLogin
          activeClaudeLogin = undefined
          if (!flow) return { ok: false, error: 'No Claude Code sign-in is currently in progress.' }
          const result = await flow.wait
          if (!result.ok) return { ok: false, error: result.error ?? 'Claude Code sign-in failed.' }
          await refreshCatalog(['claude'])
          return { ok: true, modelsCount: catalog.claude.length }
        },
        claudeLoginCancel: async () => {
          activeClaudeLogin = undefined
          await bridge.claude.resetLogin()
          return { ok: true }
        },
        claudeLogout: async () => {
          activeClaudeLogin = undefined
          const result = await bridge.claude.logout()
          for (const key of [...boundSessions.keys()]) {
            if (key.endsWith(':claude')) boundSessions.delete(key)
          }
          if (!result.ok) return { ok: false, error: result.error ?? 'Could not disconnect Claude Code.' }
          catalog.claude = []
          lastStatus.claude = {
            provider: 'claude',
            installed: true,
            signedIn: false,
          }
          await persistCatalog()
          await ctx.provider.reload()
          return { ok: true }
        },
        codexLoginStart: async (raw) => {
          const args = (raw ?? {}) as { deviceAuth?: boolean }
          const status = await bridge.codex.status()
          lastStatus.codex = status
          if (!status.installed) {
            return { ok: false, error: status.issue ?? 'codex CLI is not installed.' }
          }
          if (status.signedIn) {
            await refreshCatalog(['codex'])
            return {
              ok: true,
              alreadySignedIn: true,
              account: status.account,
              modelsCount: catalog.codex.length,
            }
          }
          try {
            const flow = await bridge.codex.loginStart(args)
            activeCodexLogin = flow
            if (flow.url) await openUrl(flow.url).catch(() => undefined)
            return {
              ok: true,
              alreadySignedIn: false,
              ...(flow.url ? { url: flow.url } : {}),
              ...(flow.userCode ? { userCode: flow.userCode } : {}),
              instructions: flow.instructions,
            }
          } catch (error) {
            return { ok: false, error: (error as Error).message }
          }
        },
        codexLoginWait: async () => {
          const flow = activeCodexLogin
          activeCodexLogin = undefined
          if (!flow) return { ok: false, error: 'No Codex sign-in is currently in progress.' }
          const result = await flow.wait
          if (!result.ok) return { ok: false, error: result.error ?? 'Codex sign-in failed.' }
          await refreshCatalog(['codex'])
          return { ok: true, modelsCount: catalog.codex.length }
        },
        codexLoginCancel: async () => {
          activeCodexLogin = undefined
          await bridge.codex.resetLogin()
          return { ok: true }
        },
        codexLogout: async () => {
          activeCodexLogin = undefined
          const result = await bridge.codex.logout()
          for (const key of [...boundSessions.keys()]) {
            if (key.endsWith(':codex')) boundSessions.delete(key)
          }
          if (!result.ok) return { ok: false, error: result.error ?? 'Could not disconnect Codex.' }
          catalog.codex = []
          lastStatus.codex = {
            provider: 'codex',
            installed: true,
            signedIn: false,
          }
          await persistCatalog()
          await ctx.provider.reload()
          return { ok: true }
        },
        setMode: async (raw) => {
          const mode = (raw as { permissionMode?: unknown }).permissionMode
          if (!isPermissionMode(mode)) return { ok: false, error: 'Invalid permission mode.' }
          prefs.permissionMode = mode
          await persistPrefs()
          return { ok: true, permissionMode: prefs.permissionMode }
        },
        setKiroAgent: async (raw) => {
          const agent = String((raw as { agent?: unknown }).agent ?? '').trim()
          prefs.kiroAgent = agent || undefined
          await persistPrefs()
          return { ok: true, agent: prefs.kiroAgent ?? 'default' }
        },
        closeSessions: async (raw) => {
          const which = (raw as { provider?: string }).provider ?? 'all'
          if (which === 'antigravity' || which === 'all') {
            await bridge.antigravity.closeAll()
            for (const key of [...boundSessions.keys()]) {
              if (key.endsWith(':antigravity')) boundSessions.delete(key)
            }
          }
          if (which === 'kiro' || which === 'all') {
            await bridge.kiro.closeAll()
            for (const key of [...boundSessions.keys()]) {
              if (key.endsWith(':kiro')) boundSessions.delete(key)
            }
          }
          if (which === 'claude' || which === 'all') {
            await bridge.claude.closeAll()
            for (const key of [...boundSessions.keys()]) {
              if (key.endsWith(':claude')) boundSessions.delete(key)
            }
          }
          if (which === 'codex' || which === 'all') {
            await bridge.codex.closeAll()
            for (const key of [...boundSessions.keys()]) {
              if (key.endsWith(':codex')) boundSessions.delete(key)
            }
          }
          return { ok: true }
        },
      })

      if (pluginOptions.autoProbe !== false) {
        void refreshCatalog().catch(() => undefined)
      }

      return async () => {
        await rpcRegistration.dispose().catch(() => undefined)
        // Drain gracefully so OpenCode plugin reconciliation / reload never aborts an active ACP turn mid-flight.
        await bridge.drainAll()
      }
    },
  })
}

export default createOpenCodePlugin()
