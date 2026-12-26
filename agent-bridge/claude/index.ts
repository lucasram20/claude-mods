import { createInterface } from 'node:readline'
import type { Readable, Writable } from 'node:stream'
import { BRIDGE_VERSION, type AgentBridge } from '../core/bridge.ts'
import type { CodexLoginFlow } from '../core/providers/codex.ts'
import type { KiroLoginFlow } from '../core/providers/kiro.ts'
import {
  isPermissionMode,
  PERMISSION_MODES,
  type PermissionMode,
  type PermissionPrompt,
  type PromptImage,
} from '../core/types.ts'

export const SERVER = { name: 'agent-bridge', version: BRIDGE_VERSION } as const

/** The newest MCP version this server speaks. Older supported ones get echoed back. */
const NEWEST_PROTOCOL = '2025-11-25'
const PROTOCOLS = ['2024-11-05', '2025-03-26', '2025-06-18', NEWEST_PROTOCOL]

type Json = Record<string, unknown>

interface Tool {
  name: string
  description: string
  inputSchema: Json
}

const RUN_PROPERTIES = {
  prompt: { type: 'string', description: 'Task prompt to send to the agent' },
  images: {
    type: 'array',
    description: 'Optional base64 image attachments forwarded as ACP image content blocks',
    items: {
      type: 'object',
      properties: {
        data: { type: 'string', description: 'Base64-encoded image bytes (without data: prefix)' },
        mimeType: { type: 'string', description: 'Image MIME type (e.g. image/png, image/jpeg)' },
      },
      required: ['data', 'mimeType'],
    },
  },
  cwd: { type: 'string', description: 'Working directory (defaults to current directory)' },
  model: { type: 'string', description: 'Model ID from status/models list' },
  effort: { type: 'string', description: 'Reasoning effort level supported by the selected model' },
  permissionMode: {
    type: 'string',
    enum: [...PERMISSION_MODES],
    description:
      'Permission policy (default: host — follows the calling coding agent permissions without mid-turn stalls)',
  },
  sessionId: { type: 'string', description: 'Existing warm session ID to continue the conversation' },
} as const

const TOOLS: readonly Tool[] = [
  {
    name: 'agy_status',
    description:
      'Checks Google Antigravity CLI (`agy acp`, isolated profile): installed, signedIn, version, profileDir, and models with per-model effort levels.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'agy_login_start',
    description:
      'Starts isolated `agy acp --login` and returns the Google OAuth URL. Does not affect your main terminal `agy` login.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'agy_login_submit',
    description: 'Submits the one-time authorization code (or redirect URL) to the waiting `agy_login_start` sign-in.',
    inputSchema: {
      type: 'object',
      properties: { code: { type: 'string', description: 'Authorization code or full redirect URL' } },
      required: ['code'],
      additionalProperties: false,
    },
  },
  {
    name: 'agy_logout',
    description: 'Disconnects the isolated Google Antigravity ACP profile without touching your main terminal `agy` account.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'agy_run',
    description:
      'Runs a task through unmodified `agy acp` in the isolated profile. Supports warm multi-turn sessions, model selection, effort levels, and permission modes.',
    inputSchema: {
      type: 'object',
      properties: RUN_PROPERTIES,
      required: ['prompt'],
      additionalProperties: false,
    },
  },
  {
    name: 'agy_sessions',
    description: 'Lists active warm Antigravity ACP sessions.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'agy_close',
    description: 'Closes one Antigravity ACP session by sessionId, or all active Antigravity sessions when omitted.',
    inputSchema: {
      type: 'object',
      properties: { sessionId: { type: 'string', description: 'Session ID to close (omit to close all)' } },
      additionalProperties: false,
    },
  },
  {
    name: 'kiro_status',
    description:
      'Checks installed Kiro CLI (`kiro-cli acp --agent-engine=v3 --auth-method=cli`): installed, signedIn, account, agents, and models (including claude-sonnet-5.6 effort levels).',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'kiro_login_start',
    description:
      'Starts `kiro-cli login --use-device-flow` and returns the verification URL and device code to complete in a browser.',
    inputSchema: {
      type: 'object',
      properties: {
        social: { type: 'string', enum: ['google', 'github'] },
        license: { type: 'string', enum: ['free', 'pro'] },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'kiro_logout',
    description: 'Signs out of the installed `kiro-cli` account (`kiro-cli logout`).',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'kiro_run',
    description:
      'Runs a task through unmodified `kiro-cli acp --agent-engine=v3 --auth-method=cli`. Supports warm sessions, agent/mode, model, effort (including claude-sonnet-5.6), and permission modes.',
    inputSchema: {
      type: 'object',
      properties: {
        ...RUN_PROPERTIES,
        agent: { type: 'string', description: 'Kiro agent/mode ID from kiro_status' },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
  },
  {
    name: 'kiro_sessions',
    description: 'Lists active warm Kiro ACP sessions.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'kiro_close',
    description: 'Closes one Kiro ACP session by sessionId, or all active Kiro sessions when omitted.',
    inputSchema: {
      type: 'object',
      properties: { sessionId: { type: 'string', description: 'Session ID to close (omit to close all)' } },
      additionalProperties: false,
    },
  },
  {
    name: 'codex_status',
    description:
      'Checks installed Codex CLI (`codex app-server`, including codex-shim / larp custom catalogs): installed, signedIn, account, and models with reasoning effort levels.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'codex_login_start',
    description: 'Starts `codex login` (optionally `--device-auth`) and returns sign-in instructions.',
    inputSchema: {
      type: 'object',
      properties: { deviceAuth: { type: 'boolean' } },
      additionalProperties: false,
    },
  },
  {
    name: 'codex_logout',
    description: 'Signs out of the installed `codex` account (`codex logout`).',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'codex_run',
    description:
      'Runs a task through unmodified `codex app-server` (preserving `~/.codex/config.toml`, `codex-shim`, and `larp`). Supports warm threads, model/effort selection, images, and permission modes.',
    inputSchema: {
      type: 'object',
      properties: RUN_PROPERTIES,
      required: ['prompt'],
      additionalProperties: false,
    },
  },
  {
    name: 'codex_sessions',
    description: 'Lists active warm Codex sessions.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'codex_close',
    description: 'Closes one Codex session by sessionId, or all active Codex sessions when omitted.',
    inputSchema: {
      type: 'object',
      properties: { sessionId: { type: 'string', description: 'Session ID to close (omit to close all)' } },
      additionalProperties: false,
    },
  },
]

class MethodError extends Error {
  code: number

  constructor(code: number, message: string) {
    super(message)
    this.code = code
  }
}

function readPermissionMode(raw: unknown): PermissionMode {
  return isPermissionMode(raw) ? raw : 'host'
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

/**
 * Answers MCP over stdio using the shared `core/bridge.ts` (`antigravity` + `kiro`),
 * giving Claude Code the exact same isolated Antigravity profile, Kiro ACP v3 support,
 * model/effort discovery, and permission safeguards as OpenCode and Pi.
 */
export function serve(input: Readable, output: Writable, bridge: AgentBridge): void {
  const lines = createInterface({ input })
  const send = (message: unknown) => output.write(`${JSON.stringify(message)}\n`)
  let activeKiroLogin: KiroLoginFlow | undefined
  let activeCodexLogin: CodexLoginFlow | undefined

  const runProviderTurn = async (provider: 'antigravity' | 'kiro' | 'codex', raw: unknown) => {
    const args = (raw ?? {}) as Json
    const prompt = asString(args.prompt)
    if (!prompt) throw new Error('`prompt` is required and must be a non-empty string.')
    const cwd = asString(args.cwd) ?? process.cwd()
    const model = asString(args.model)
    const effort = asString(args.effort)
    const agent = provider === 'kiro' ? asString(args.agent) : undefined
    const sessionId = asString(args.sessionId)
    const permissionMode = readPermissionMode(args.permissionMode)
    const images: PromptImage[] = Array.isArray(args.images)
      ? args.images
          .map((item) => {
            if (!item || typeof item !== 'object') return undefined
            const rec = item as { data?: unknown; mimeType?: unknown }
            const data = typeof rec.data === 'string' ? rec.data.trim() : ''
            const mimeType = typeof rec.mimeType === 'string' ? rec.mimeType.trim() : ''
            return data && mimeType.startsWith('image/') ? { data, mimeType } : undefined
          })
          .filter((entry): entry is PromptImage => Boolean(entry))
      : []
    const deniedPrompts: { title: string; kind: string; detail?: string }[] = []

    const target =
      provider === 'antigravity' ? bridge.antigravity : provider === 'kiro' ? bridge.kiro : bridge.codex
    const result = await target.runTurn({
      prompt,
      ...(images.length > 0 ? { images } : {}),
      cwd,
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      ...(agent ? { agent } : {}),
      ...(sessionId ? { sessionId } : {}),
      permissionMode,
      onPermission: async (perm: PermissionPrompt) => {
        // Headless MCP has no interactive dialog; fail closed and report blocked requests back to Claude Code.
        deniedPrompts.push({
          title: perm.title,
          kind: perm.kind,
          ...(perm.detail ? { detail: perm.detail } : {}),
        })
        return { outcome: 'cancelled' }
      },
    })

    return {
      ...result,
      ...(deniedPrompts.length > 0 ? { deniedPermissionPrompts: deniedPrompts } : {}),
    }
  }

  const call = async (name: unknown, raw: unknown): Promise<unknown> => {
    const args = (raw ?? {}) as Json
    switch (name) {
      case 'agy_status':
        return bridge.antigravity.status()
      case 'agy_login_start':
        return bridge.antigravity.loginStart()
      case 'agy_login_submit':
        return bridge.antigravity.loginSubmit(typeof args.code === 'string' ? args.code : '')
      case 'agy_logout':
        return bridge.antigravity.logout()
      case 'agy_run':
        return runProviderTurn('antigravity', args)
      case 'agy_sessions':
        return { sessions: bridge.antigravity.listSessions() }
      case 'agy_close': {
        const id = asString(args.sessionId)
        if (id) return { closed: await bridge.antigravity.closeSession(id), sessionId: id }
        await bridge.antigravity.closeAll()
        return { closedAll: true }
      }
      case 'kiro_status':
        return bridge.kiro.status()
      case 'kiro_login_start': {
        const social = args.social === 'google' || args.social === 'github' ? args.social : undefined
        const license = args.license === 'free' || args.license === 'pro' ? args.license : undefined
        const flow = await bridge.kiro.loginStart({
          ...(social ? { social } : {}),
          ...(license ? { license } : {}),
        })
        activeKiroLogin = flow
        // Let background device login finish without blocking the MCP reply.
        void flow.wait.finally(() => {
          if (activeKiroLogin === flow) activeKiroLogin = undefined
        })
        return {
          ...(flow.url ? { url: flow.url } : {}),
          ...(flow.userCode ? { userCode: flow.userCode } : {}),
          instructions: flow.instructions,
        }
      }
      case 'kiro_logout':
        activeKiroLogin = undefined
        return bridge.kiro.logout()
      case 'kiro_run':
        return runProviderTurn('kiro', args)
      case 'kiro_sessions':
        return { sessions: bridge.kiro.listSessions() }
      case 'kiro_close': {
        const id = asString(args.sessionId)
        if (id) return { closed: await bridge.kiro.closeSession(id), sessionId: id }
        await bridge.kiro.closeAll()
        return { closedAll: true }
      }
      case 'codex_status':
        return bridge.codex.status()
      case 'codex_login_start': {
        const deviceAuth = args.deviceAuth === true
        const flow = await bridge.codex.loginStart(deviceAuth ? { deviceAuth: true } : undefined)
        activeCodexLogin = flow
        void flow.wait.finally(() => {
          if (activeCodexLogin === flow) activeCodexLogin = undefined
        })
        return {
          ...(flow.url ? { url: flow.url } : {}),
          ...(flow.userCode ? { userCode: flow.userCode } : {}),
          instructions: flow.instructions,
        }
      }
      case 'codex_logout':
        activeCodexLogin = undefined
        return bridge.codex.logout()
      case 'codex_run':
        return runProviderTurn('codex', args)
      case 'codex_sessions':
        return { sessions: bridge.codex.listSessions() }
      case 'codex_close': {
        const id = asString(args.sessionId)
        if (id) return { closed: await bridge.codex.closeSession(id), sessionId: id }
        await bridge.codex.closeAll()
        return { closedAll: true }
      }
      default:
        throw new MethodError(-32601, `Unknown tool: ${String(name)}`)
    }
  }

  const handle = async (message: Json): Promise<unknown> => {
    switch (message.method) {
      case 'initialize': {
        const requested = (message.params as { protocolVersion?: string } | undefined)?.protocolVersion
        return {
          protocolVersion: requested && PROTOCOLS.includes(requested) ? requested : NEWEST_PROTOCOL,
          capabilities: { tools: {} },
          serverInfo: SERVER,
        }
      }
      case 'ping':
        return {}
      case 'tools/list':
        return { tools: TOOLS }
      case 'tools/call': {
        const params = (message.params ?? {}) as { name?: unknown; arguments?: unknown }
        try {
          const result = await call(params.name, params.arguments)
          return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], isError: false }
        } catch (error) {
          if (error instanceof MethodError) throw error
          return { content: [{ type: 'text', text: (error as Error).message }], isError: true }
        }
      }
      default:
        throw new MethodError(-32601, `Unknown method: ${String(message.method)}`)
    }
  }

  lines.on('line', (line) => {
    if (!line.trim()) return
    let message: Json
    try {
      message = JSON.parse(line) as Json
    } catch {
      return
    }
    const id = message.id
    if (id === undefined || typeof message.method !== 'string') return
    handle(message).then(
      (result) => send({ jsonrpc: '2.0', id, result }),
      (error: unknown) =>
        send({
          jsonrpc: '2.0',
          id,
          error: {
            code: error instanceof MethodError ? error.code : -32603,
            message: error instanceof Error ? error.message : String(error),
          },
        }),
    )
  })
}
