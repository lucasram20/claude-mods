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
import { createPiPermissionHandler, runPiAntigravityLogin, runPiKiroLogin } from './bridge-ui.ts'
import type { PiExtensionAPI, PiExtensionContext, PiToolResult } from './types.ts'

export interface PiBridgeExtensionOptions extends AgentBridgeOptions {
  openBrowser?: (url: string) => Promise<void>
}

const STATUS_KEY = 'agent-bridge'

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

function jsonResult(value: unknown, isError = false): PiToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    details: value,
    ...(isError ? { isError: true } : {}),
  }
}

export function createPiExtension(extensionOptions: PiBridgeExtensionOptions = {}) {
  return function registerAgentBridge(pi: PiExtensionAPI): void {
    const bridge = createAgentBridge({
      clientInfo: { name: 'claude-mods-agent-bridge', version: BRIDGE_VERSION },
      ...extensionOptions,
    })
    const openUrl = extensionOptions.openBrowser ?? openInBrowser
    const activeDirectSessions = new Map<ProviderId, string>()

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

    const readMode = (value: unknown): PermissionMode | undefined =>
      isPermissionMode(value) ? value : undefined

    const runDirectCommand = async (provider: ProviderId, rawArgs: string, ctx: PiExtensionContext) => {
      const parsed = parseBridgeCommand(rawArgs)
      const target = provider === 'antigravity' ? bridge.antigravity : bridge.kiro

      if (parsed.action === 'help') return showDirectMessage(formatCommandHelp(provider))
      if (parsed.action === 'error') {
        ctx.ui.notify(parsed.message, 'warning')
        return showDirectMessage(`${parsed.message}\n\n${formatCommandHelp(provider)}`)
      }
      if (parsed.action === 'status') return showDirectMessage(formatStatus(await target.status()))
      if (parsed.action === 'models') return showDirectMessage(formatModels(await target.status()))
      if (parsed.action === 'sessions') return showDirectMessage(formatSessions(provider, target.listSessions()))
      if (parsed.action === 'close') {
        if (parsed.sessionId) {
          const closed = await target.closeSession(parsed.sessionId)
          if (activeDirectSessions.get(provider) === parsed.sessionId) activeDirectSessions.delete(provider)
          return showDirectMessage(closed ? `Closed ${parsed.sessionId}.` : `No active session "${parsed.sessionId}".`)
        }
        await target.closeAll()
        activeDirectSessions.delete(provider)
        return showDirectMessage(`Closed all active ${provider} ACP sessions.`)
      }

      const reusedSessionId = parsed.freshSession ? undefined : (parsed.sessionId ?? activeDirectSessions.get(provider))
      const label = provider === 'antigravity' ? 'Antigravity' : 'Kiro'
      ctx.ui.setStatus(STATUS_KEY, `${label}: running ACP turn...`)

      try {
        const result = await target.runTurn({
          prompt: parsed.prompt,
          cwd: ctx.cwd || process.cwd(),
          ...(reusedSessionId ? { sessionId: reusedSessionId } : {}),
          ...(parsed.model ? { model: parsed.model } : {}),
          ...(parsed.effort ? { effort: parsed.effort } : {}),
          ...(parsed.agent ? { agent: parsed.agent } : {}),
          ...(parsed.permissionMode ? { permissionMode: parsed.permissionMode } : {}),
          signal: ctx.signal,
          onEvent: (event) => {
            if (event.type === 'tool_call') {
              ctx.ui.setStatus(STATUS_KEY, `${label}: ${event.title}`)
            }
          },
          onPermission: createPiPermissionHandler(ctx, ctx.signal),
        })
        activeDirectSessions.set(provider, result.sessionId)
        showDirectMessage(formatTurnResult(result), result)
      } catch (error) {
        if (reusedSessionId && activeDirectSessions.get(provider) === reusedSessionId) {
          activeDirectSessions.delete(provider)
        }
        const message = `${label} ACP failed: ${(error as Error).message}`
        ctx.ui.notify(message, 'error')
        showDirectMessage(message)
      } finally {
        ctx.ui.setStatus(STATUS_KEY, undefined)
      }
    }

    // Direct slash commands (zero host-LLM turn)
    pi.registerCommand('agy', {
      description: 'Run or manage isolated Google Antigravity CLI ACP sessions directly',
      handler: (args, ctx) => runDirectCommand('antigravity', args, ctx),
    })

    pi.registerCommand('agy-login', {
      description: 'Sign in to Google Antigravity in an isolated agent-bridge profile',
      handler: (_args, ctx) => runPiAntigravityLogin(bridge.antigravity, ctx, showDirectMessage, openUrl),
    })

    pi.registerCommand('kiro', {
      description: 'Run or manage Kiro CLI ACP v3 sessions directly',
      handler: (args, ctx) => runDirectCommand('kiro', args, ctx),
    })

    pi.registerCommand('kiro-login', {
      description: 'Sign in to Kiro CLI via device flow',
      handler: (args, ctx) => runPiKiroLogin(bridge.kiro, ctx, showDirectMessage, openUrl, parseKiroLoginArgs(args)),
    })

    // Host LLM subagent tools (JSON Schema validated natively by Pi's pi-schema)
    const emptySchema = { type: 'object', properties: {}, additionalProperties: false }
    const sessionsSchema = {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'close', 'close_all'], description: 'Default: list' },
        sessionId: { type: 'string', description: 'Session ID to close when action is "close"' },
      },
      additionalProperties: false,
    }

    pi.registerTool({
      name: 'agy_status',
      label: 'Antigravity status',
      description: 'Checks the isolated Google Antigravity CLI profile, sign-in status, and available models.',
      promptSnippet: 'Check isolated Antigravity CLI ACP status and available models',
      parameters: emptySchema,
      async execute() {
        return jsonResult(await bridge.antigravity.status())
      },
    })

    pi.registerTool({
      name: 'agy_login_start',
      label: 'Antigravity login start',
      description: 'Starts isolated `agy acp --login` and returns the Google OAuth URL.',
      parameters: emptySchema,
      async execute() {
        return jsonResult(await bridge.antigravity.loginStart())
      },
    })

    pi.registerTool({
      name: 'agy_login_submit',
      label: 'Antigravity login submit',
      description: 'Submits the one-time Google authorization code to the waiting isolated Antigravity sign-in.',
      parameters: {
        type: 'object',
        properties: {
          code: { type: 'string', description: 'Authorization code or redirect URL from the Google sign-in page' },
        },
        required: ['code'],
        additionalProperties: false,
      },
      async execute(_toolCallId, params) {
        return jsonResult(await bridge.antigravity.loginSubmit(String(params.code ?? '')))
      },
    })

    pi.registerTool({
      name: 'agy_run',
      label: 'Antigravity ACP',
      description:
        'Delegates a whole coding task to the unmodified Google Antigravity CLI (`agy acp`) in its isolated profile. Pass sessionId to continue a warm ACP session.',
      promptSnippet: 'Delegate a task to Google Antigravity CLI over ACP (isolated account)',
      parameters: {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: 'Task to delegate to Antigravity ACP' },
          sessionId: { type: 'string', description: 'Optional existing agy session ID to continue' },
          model: { type: 'string', description: 'Antigravity model ID (see agy_status)' },
          effort: { type: 'string', description: 'Thinking level if supported by the model' },
          permissionMode: { type: 'string', enum: [...PERMISSION_MODES], description: 'Default: supervised' },
          cwd: { type: 'string', description: 'Working directory (defaults to current project directory)' },
        },
        required: ['prompt'],
        additionalProperties: false,
      },
      async execute(_toolCallId, params, signal, onUpdate, ctx) {
        const mode = readMode(params.permissionMode)
        const result = await bridge.antigravity.runTurn({
          prompt: String(params.prompt ?? ''),
          cwd: typeof params.cwd === 'string' && params.cwd.trim() ? params.cwd : ctx.cwd || process.cwd(),
          ...(typeof params.sessionId === 'string' && params.sessionId ? { sessionId: params.sessionId } : {}),
          ...(typeof params.model === 'string' && params.model ? { model: params.model } : {}),
          ...(typeof params.effort === 'string' && params.effort ? { effort: params.effort } : {}),
          ...(mode ? { permissionMode: mode } : {}),
          signal,
          onEvent: (event) => {
            if (event.type === 'tool_call') {
              onUpdate?.({
                content: [{ type: 'text', text: `[Antigravity] ${event.title}${event.status ? ` (${event.status})` : ''}` }],
                details: event,
              })
            }
          },
          onPermission: createPiPermissionHandler(ctx, signal),
        })
        return jsonResult(result)
      },
    })

    pi.registerTool({
      name: 'agy_sessions',
      label: 'Antigravity sessions',
      description: 'Lists or closes active warm Antigravity ACP sessions.',
      parameters: sessionsSchema,
      async execute(_toolCallId, params) {
        if (params.action === 'close_all') {
          await bridge.antigravity.closeAll()
          return jsonResult({ closedAll: true })
        }
        if (params.action === 'close' && typeof params.sessionId === 'string') {
          return jsonResult({ sessionId: params.sessionId, closed: await bridge.antigravity.closeSession(params.sessionId) })
        }
        return jsonResult({ sessions: bridge.antigravity.listSessions() })
      },
    })

    pi.registerTool({
      name: 'kiro_status',
      label: 'Kiro status',
      description: 'Checks Kiro CLI installation, sign-in account, available models, and Kiro agents.',
      promptSnippet: 'Check Kiro CLI ACP v3 status, models, and agents',
      parameters: emptySchema,
      async execute() {
        return jsonResult(await bridge.kiro.status())
      },
    })

    pi.registerTool({
      name: 'kiro_login',
      label: 'Kiro login',
      description: 'Starts `kiro-cli login --use-device-flow` and returns the verification link and device code.',
      parameters: {
        type: 'object',
        properties: {
          social: { type: 'string', enum: ['google', 'github'] },
          license: { type: 'string', enum: ['free', 'pro'] },
        },
        additionalProperties: false,
      },
      async execute(_toolCallId, params) {
        const flow = await bridge.kiro.loginStart({
          ...(params.social === 'google' || params.social === 'github' ? { social: params.social } : {}),
          ...(params.license === 'free' || params.license === 'pro' ? { license: params.license } : {}),
        })
        if (flow.url) await openUrl(flow.url).catch(() => undefined)
        return jsonResult({
          ...(flow.url ? { url: flow.url } : {}),
          ...(flow.userCode ? { userCode: flow.userCode } : {}),
          instructions: flow.instructions,
        })
      },
    })

    pi.registerTool({
      name: 'kiro_run',
      label: 'Kiro ACP',
      description:
        'Delegates a whole coding task to the unmodified Kiro CLI over ACP v3 (`--agent-engine=v3 --auth-method=cli`). Pass sessionId to continue a warm ACP session.',
      promptSnippet: 'Delegate a task to Kiro CLI over ACP v3',
      parameters: {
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
      },
      async execute(_toolCallId, params, signal, onUpdate, ctx) {
        const mode = readMode(params.permissionMode)
        const result = await bridge.kiro.runTurn({
          prompt: String(params.prompt ?? ''),
          cwd: typeof params.cwd === 'string' && params.cwd.trim() ? params.cwd : ctx.cwd || process.cwd(),
          ...(typeof params.sessionId === 'string' && params.sessionId ? { sessionId: params.sessionId } : {}),
          ...(typeof params.model === 'string' && params.model ? { model: params.model } : {}),
          ...(typeof params.agent === 'string' && params.agent ? { agent: params.agent } : {}),
          ...(typeof params.effort === 'string' && params.effort ? { effort: params.effort } : {}),
          ...(mode ? { permissionMode: mode } : {}),
          signal,
          onEvent: (event) => {
            if (event.type === 'tool_call') {
              onUpdate?.({
                content: [{ type: 'text', text: `[Kiro] ${event.title}${event.status ? ` (${event.status})` : ''}` }],
                details: event,
              })
            }
          },
          onPermission: createPiPermissionHandler(ctx, signal),
        })
        return jsonResult(result)
      },
    })

    pi.registerTool({
      name: 'kiro_sessions',
      label: 'Kiro sessions',
      description: 'Lists or closes active warm Kiro ACP sessions.',
      parameters: sessionsSchema,
      async execute(_toolCallId, params) {
        if (params.action === 'close_all') {
          await bridge.kiro.closeAll()
          return jsonResult({ closedAll: true })
        }
        if (params.action === 'close' && typeof params.sessionId === 'string') {
          return jsonResult({ sessionId: params.sessionId, closed: await bridge.kiro.closeSession(params.sessionId) })
        }
        return jsonResult({ sessions: bridge.kiro.listSessions() })
      },
    })

    // Ensure no orphan `agy` or `kiro-cli` processes survive Pi exit or reload.
    pi.on('session_shutdown', async () => {
      await bridge.closeAll()
    })
  }
}

export default createPiExtension()
