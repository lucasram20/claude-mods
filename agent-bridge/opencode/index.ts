import { Plugin } from '@opencode/plugin'
import {
  BRIDGE_VERSION,
  createAgentBridge,
  formatCommandHelp,
  formatModels,
  formatSessions,
  formatStatus,
  formatTurnResult,
  parseBridgeCommand,
  type AgentBridgeOptions,
} from '../core/bridge.ts'
import { openInBrowser } from '../core/profile.ts'
import { isPermissionMode, PERMISSION_MODES, type PermissionMode, type ProviderId } from '../core/types.ts'
import { createOpenCodePermissionHandler, type OpenCodePermissionBridgeHost } from './bridge-ui.ts'
import { createKiroSignIn, createSignIn, type SignInHost } from './sign-in.ts'

export interface OpenCodeBridgePluginOptions extends AgentBridgeOptions {
  openBrowser?: (url: string) => Promise<void>
}

function stripLeadingCommand(raw: string, commandName: string): string {
  const trimmed = raw.trim()
  const prefix = `/${commandName}`
  if (trimmed === prefix) return ''
  if (trimmed.startsWith(`${prefix} `) || trimmed.startsWith(`${prefix}\t`)) {
    return trimmed.slice(prefix.length).trim()
  }
  return trimmed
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

export function createOpenCodePlugin(pluginOptions: OpenCodeBridgePluginOptions = {}) {
  return Plugin.define({
    id: 'agent-bridge',
    async setup(ctx: Plugin.Context) {
      const bridge = createAgentBridge({
        clientInfo: { name: 'claude-mods-agent-bridge', version: BRIDGE_VERSION },
        ...pluginOptions,
      })
      const openUrl = pluginOptions.openBrowser ?? openInBrowser
      const activeDirectSessions = new Map<string, string>()

      const directKey = (sessionID: string, provider: ProviderId) => `${sessionID}:${provider}`
      const defaultCwd = () => String(ctx.location.directory || process.cwd())

      type SessionID = Parameters<Plugin.Context['session']['synthetic']>[0]['sessionID']
      type AgentID = Parameters<Plugin.Context['permission']['assert']>[0]['agent']

      const makeSignInHost = (sessionID: SessionID): SignInHost => ({
        show: async (text) => {
          await ctx.session.synthetic({ sessionID, text })
        },
        ask: async (description) => {
          const form = await ctx.session.form.create({
            sessionID,
            title: 'Google Antigravity sign-in',
            fields: [{ key: 'code', type: 'string', title: 'Authorization code', required: true, description }],
          })
          return form.id
        },
        state: async (formID) => {
          const { state } = await ctx.session.form.get({ sessionID, formID })
          if (state.status === 'answered') return { code: String(state.answer.code ?? '') }
          if (state.status === 'cancelled') return { cancelled: true }
          return 'pending'
        },
        cancel: async (formID, message) => {
          await ctx.session.form.cancel({ sessionID, formID, message })
        },
        open: openUrl,
      })

      const makePermissionHost = (
        sessionID: SessionID,
        toolMeta?: {
          agent: AgentID
          messageID: string
          callID: string
        },
      ): OpenCodePermissionBridgeHost => ({
        ...(toolMeta
          ? {
              assertPermission: async ({ action, resources, metadata }) => {
                await ctx.permission.assert({
                  sessionID,
                  agent: toolMeta.agent,
                  action,
                  resources,
                  ...(metadata ? { metadata } : {}),
                  source: { type: 'tool', messageID: toolMeta.messageID, id: toolMeta.callID },
                })
              },
            }
          : {}),
        createChoiceForm: async ({ title, description, options }) => {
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
          const { state } = await ctx.session.form.get({ sessionID, formID })
          if (state.status === 'answered') return { choice: String(state.answer.choice ?? '') }
          if (state.status === 'cancelled') return { cancelled: true }
          return 'pending'
        },
        cancelForm: async (formID, message) => {
          await ctx.session.form.cancel({ sessionID, formID, message })
        },
      })

      const runDirectCommand = async (provider: ProviderId, sessionID: SessionID, rawArgs: string) => {
        const parsed = parseBridgeCommand(rawArgs)
        const target = provider === 'antigravity' ? bridge.antigravity : bridge.kiro
        const show = (text: string) => ctx.session.synthetic({ sessionID, text })

        if (parsed.action === 'help') return show(formatCommandHelp(provider))
        if (parsed.action === 'error') return show(`${parsed.message}\n\n${formatCommandHelp(provider)}`)
        if (parsed.action === 'status') return show(formatStatus(await target.status()))
        if (parsed.action === 'models') return show(formatModels(await target.status()))
        if (parsed.action === 'sessions') return show(formatSessions(provider, target.listSessions()))
        if (parsed.action === 'close') {
          if (parsed.sessionId) {
            const closed = await target.closeSession(parsed.sessionId)
            if (activeDirectSessions.get(directKey(String(sessionID), provider)) === parsed.sessionId) {
              activeDirectSessions.delete(directKey(String(sessionID), provider))
            }
            return show(closed ? `Closed ${parsed.sessionId}.` : `No active session "${parsed.sessionId}".`)
          }
          await target.closeAll()
          activeDirectSessions.delete(directKey(String(sessionID), provider))
          return show(`Closed all active ${provider} ACP sessions.`)
        }

        const key = directKey(String(sessionID), provider)
        const reusedSessionId = parsed.freshSession ? undefined : (parsed.sessionId ?? activeDirectSessions.get(key))

        try {
          const result = await target.runTurn({
            prompt: parsed.prompt,
            cwd: defaultCwd(),
            ...(reusedSessionId ? { sessionId: reusedSessionId } : {}),
            ...(parsed.model ? { model: parsed.model } : {}),
            ...(parsed.effort ? { effort: parsed.effort } : {}),
            ...(parsed.agent ? { agent: parsed.agent } : {}),
            ...(parsed.permissionMode ? { permissionMode: parsed.permissionMode } : {}),
            onPermission: createOpenCodePermissionHandler(makePermissionHost(sessionID)),
          })
          activeDirectSessions.set(key, result.sessionId)
          await show(formatTurnResult(result))
        } catch (error) {
          if (reusedSessionId && activeDirectSessions.get(key) === reusedSessionId) {
            activeDirectSessions.delete(key)
          }
          await show(`${provider} ACP failed: ${(error as Error).message}`)
        }
      }

      const agySignInBySession = new Map<string, ReturnType<typeof createSignIn>>()
      const kiroSignInBySession = new Map<string, ReturnType<typeof createKiroSignIn>>()

      await ctx.command.transform((editor) => {
        editor.add({
          name: 'agy-login',
          description: 'Sign in to Google Antigravity in an isolated agent-bridge profile',
          execute: async ({ sessionID }) => {
            const key = String(sessionID)
            let flow = agySignInBySession.get(key)
            if (!flow) {
              flow = createSignIn(bridge.antigravity, makeSignInHost(sessionID))
              agySignInBySession.set(key, flow)
            }
            void flow.start()
          },
        })

        editor.add({
          name: 'agy',
          description: 'Run or manage Google Antigravity ACP sessions directly without a host LLM turn',
          execute: async ({ sessionID, prompt }) => {
            const args = stripLeadingCommand(prompt.text, 'agy')
            void runDirectCommand('antigravity', sessionID, args)
          },
        })

        editor.add({
          name: 'kiro-login',
          description: 'Sign in to Kiro CLI via device flow',
          execute: async ({ sessionID, prompt }) => {
            const args = stripLeadingCommand(prompt.text, 'kiro-login')
            const key = String(sessionID)
            const flow =
              kiroSignInBySession.get(key) ??
              createKiroSignIn(
                bridge.kiro,
                {
                  show: async (text) => {
                    await ctx.session.synthetic({ sessionID, text })
                  },
                  open: openUrl,
                },
                parseKiroLoginArgs(args),
              )
            kiroSignInBySession.set(key, flow)
            void flow.start()
          },
        })

        editor.add({
          name: 'kiro',
          description: 'Run or manage Kiro ACP v3 sessions directly without a host LLM turn',
          execute: async ({ sessionID, prompt }) => {
            const args = stripLeadingCommand(prompt.text, 'kiro')
            void runDirectCommand('kiro', sessionID, args)
          },
        })
      })

      const noInput = { type: 'object', properties: {}, additionalProperties: false }
      const codeInput = {
        type: 'object',
        properties: { code: { type: 'string', description: 'Authorization code or redirect URL from the Google sign-in page' } },
        required: ['code'],
        additionalProperties: false,
      }
      const sessionsInput = {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'close', 'close_all'], description: 'Default: list' },
          sessionId: { type: 'string', description: 'Session ID to close when action is "close"' },
        },
        additionalProperties: false,
      }
      const agyRunInput = {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: 'Task to delegate to Google Antigravity ACP' },
          sessionId: { type: 'string', description: 'Optional existing agy session ID to continue' },
          model: { type: 'string', description: 'Antigravity model ID (see agy_status)' },
          effort: { type: 'string', description: 'Thinking level if supported by the model' },
          permissionMode: { type: 'string', enum: [...PERMISSION_MODES], description: 'Default: supervised' },
          cwd: { type: 'string', description: 'Working directory (defaults to current project directory)' },
        },
        required: ['prompt'],
        additionalProperties: false,
      }
      const kiroRunInput = {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: 'Task to delegate to Kiro ACP v3' },
          sessionId: { type: 'string', description: 'Optional existing kiro session ID to continue' },
          model: { type: 'string', description: 'Kiro model ID (see kiro_status)' },
          agent: { type: 'string', description: 'Kiro agent mode ID (see kiro_status)' },
          effort: { type: 'string', description: 'Reasoning effort level if supported by the model' },
          permissionMode: { type: 'string', enum: [...PERMISSION_MODES], description: 'Default: supervised' },
          cwd: { type: 'string', description: 'Working directory (defaults to current project directory)' },
        },
        required: ['prompt'],
        additionalProperties: false,
      }
      const kiroLoginInput = {
        type: 'object',
        properties: {
          social: { type: 'string', enum: ['google', 'github'] },
          license: { type: 'string', enum: ['free', 'pro'] },
        },
        additionalProperties: false,
      }

      const reply = (value: unknown) => ({ content: JSON.stringify(value, null, 2) })
      const agyOpts = { namespace: 'agy', codemode: true }
      const kiroOpts = { namespace: 'kiro', codemode: true }

      const readMode = (value: unknown): PermissionMode | undefined =>
        isPermissionMode(value) ? value : undefined

      await ctx.tool.transform((editor) => {
        editor.namespace({
          name: 'agy',
          description: 'Delegate tasks and manage isolated Google Antigravity CLI ACP sessions',
        })
        editor.add({
          name: 'status',
          description: 'Checks the isolated Antigravity CLI profile, sign-in status, and available models.',
          input: noInput,
          options: agyOpts,
          execute: async () => reply(await bridge.antigravity.status()),
        })
        editor.add({
          name: 'login_start',
          description: 'Starts isolated `agy acp --login` and returns the Google OAuth URL.',
          input: noInput,
          options: agyOpts,
          execute: async () => reply(await bridge.antigravity.loginStart()),
        })
        editor.add({
          name: 'login_submit',
          description: 'Submits the one-time authorization code to the waiting isolated Antigravity sign-in.',
          input: codeInput,
          options: agyOpts,
          execute: async (input) =>
            reply(await bridge.antigravity.loginSubmit(String((input as { code?: unknown }).code ?? ''))),
        })
        editor.add({
          name: 'run',
          description:
            'Delegates a whole coding task to the unmodified Antigravity CLI over ACP using the isolated profile. Reuses warm sessions when sessionId is passed.',
          input: agyRunInput,
          options: agyOpts,
          execute: async (raw, toolCtx) => {
            const args = raw as Record<string, unknown>
            const mode = readMode(args.permissionMode)
            const result = await bridge.antigravity.runTurn({
              prompt: String(args.prompt ?? ''),
              cwd: typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd : defaultCwd(),
              ...(typeof args.sessionId === 'string' && args.sessionId ? { sessionId: args.sessionId } : {}),
              ...(typeof args.model === 'string' && args.model ? { model: args.model } : {}),
              ...(typeof args.effort === 'string' && args.effort ? { effort: args.effort } : {}),
              ...(mode ? { permissionMode: mode } : {}),
              signal: toolCtx.signal,
              onEvent: (event) => {
                if (event.type === 'tool_call') {
                  void toolCtx.progress({ provider: 'antigravity', tool: event.title, status: event.status }).catch(() => undefined)
                }
              },
              onPermission: createOpenCodePermissionHandler(
                makePermissionHost(toolCtx.sessionID, {
                  agent: toolCtx.agent,
                  messageID: String(toolCtx.messageID),
                  callID: String(toolCtx.id),
                }),
                { signal: toolCtx.signal },
              ),
            })
            return reply(result)
          },
        })
        editor.add({
          name: 'sessions',
          description: 'Lists or closes active warm Antigravity ACP sessions.',
          input: sessionsInput,
          options: agyOpts,
          execute: async (raw) => {
            const args = (raw ?? {}) as { action?: unknown; sessionId?: unknown }
            if (args.action === 'close_all') {
              await bridge.antigravity.closeAll()
              return reply({ closedAll: true })
            }
            if (args.action === 'close' && typeof args.sessionId === 'string') {
              return reply({ sessionId: args.sessionId, closed: await bridge.antigravity.closeSession(args.sessionId) })
            }
            return reply({ sessions: bridge.antigravity.listSessions() })
          },
        })

        editor.namespace({
          name: 'kiro',
          description: 'Delegate tasks and manage Kiro CLI ACP v3 sessions',
        })
        editor.add({
          name: 'status',
          description: 'Checks Kiro CLI installation, sign-in account, available models, and Kiro agents.',
          input: noInput,
          options: kiroOpts,
          execute: async () => reply(await bridge.kiro.status()),
        })
        editor.add({
          name: 'login',
          description: 'Starts `kiro-cli login --use-device-flow` and returns the verification link and code.',
          input: kiroLoginInput,
          options: kiroOpts,
          execute: async (raw) => {
            const args = (raw ?? {}) as { social?: unknown; license?: unknown }
            const flow = await bridge.kiro.loginStart({
              ...(args.social === 'google' || args.social === 'github' ? { social: args.social } : {}),
              ...(args.license === 'free' || args.license === 'pro' ? { license: args.license } : {}),
            })
            if (flow.url) await openUrl(flow.url).catch(() => undefined)
            return reply({
              ...(flow.url ? { url: flow.url } : {}),
              ...(flow.userCode ? { userCode: flow.userCode } : {}),
              instructions: flow.instructions,
            })
          },
        })
        editor.add({
          name: 'run',
          description:
            'Delegates a whole coding task to the unmodified Kiro CLI over ACP v3 (`--agent-engine=v3 --auth-method=cli`). Reuses warm sessions when sessionId is passed.',
          input: kiroRunInput,
          options: kiroOpts,
          execute: async (raw, toolCtx) => {
            const args = raw as Record<string, unknown>
            const mode = readMode(args.permissionMode)
            const result = await bridge.kiro.runTurn({
              prompt: String(args.prompt ?? ''),
              cwd: typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd : defaultCwd(),
              ...(typeof args.sessionId === 'string' && args.sessionId ? { sessionId: args.sessionId } : {}),
              ...(typeof args.model === 'string' && args.model ? { model: args.model } : {}),
              ...(typeof args.agent === 'string' && args.agent ? { agent: args.agent } : {}),
              ...(typeof args.effort === 'string' && args.effort ? { effort: args.effort } : {}),
              ...(mode ? { permissionMode: mode } : {}),
              signal: toolCtx.signal,
              onEvent: (event) => {
                if (event.type === 'tool_call') {
                  void toolCtx.progress({ provider: 'kiro', tool: event.title, status: event.status }).catch(() => undefined)
                }
              },
              onPermission: createOpenCodePermissionHandler(
                makePermissionHost(toolCtx.sessionID, {
                  agent: toolCtx.agent,
                  messageID: String(toolCtx.messageID),
                  callID: String(toolCtx.id),
                }),
                { signal: toolCtx.signal },
              ),
            })
            return reply(result)
          },
        })
        editor.add({
          name: 'sessions',
          description: 'Lists or closes active warm Kiro ACP sessions.',
          input: sessionsInput,
          options: kiroOpts,
          execute: async (raw) => {
            const args = (raw ?? {}) as { action?: unknown; sessionId?: unknown }
            if (args.action === 'close_all') {
              await bridge.kiro.closeAll()
              return reply({ closedAll: true })
            }
            if (args.action === 'close' && typeof args.sessionId === 'string') {
              return reply({ sessionId: args.sessionId, closed: await bridge.kiro.closeSession(args.sessionId) })
            }
            return reply({ sessions: bridge.kiro.listSessions() })
          },
        })
      })

      return async () => {
        await bridge.closeAll()
      }
    },
  })
}

export default createOpenCodePlugin()
