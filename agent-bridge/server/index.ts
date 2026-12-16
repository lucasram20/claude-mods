import { createInterface } from 'node:readline'
import type { Readable, Writable } from 'node:stream'
import type { Antigravity } from './antigravity.ts'

export const SERVER = { name: 'agent-bridge', version: '0.1.0' } as const

/** The newest MCP version this server speaks. Older ones get the same answer, because it only lists and calls tools. */
const NEWEST_PROTOCOL = '2025-11-25'
const PROTOCOLS = ['2024-11-05', '2025-03-26', '2025-06-18', NEWEST_PROTOCOL]

type Json = Record<string, unknown>

interface Tool {
  name: string
  description: string
  inputSchema: Json
}

const STATUS: Tool = {
  name: 'agy_status',
  description: 'Checks the Google Antigravity CLI: whether `agy` is installed, and whether this plugin is signed in.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
}

const LOGIN_START: Tool = {
  name: 'agy_login_start',
  description:
    "Starts Antigravity's own sign-in (`agy acp --login`) and returns the Google link the user has to open. " +
    'After signing in, that page shows an authorization code: send it with agy_login_submit. ' +
    'Each call replaces a sign-in that is still waiting.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
}

const LOGIN_SUBMIT: Tool = {
  name: 'agy_login_submit',
  description: 'Hands the authorization code from the Google sign-in page to the waiting agy sign-in. A code works once.',
  inputSchema: {
    type: 'object',
    properties: { code: { type: 'string', description: 'The authorization code, or the full address of the page Google lands on' } },
    required: ['code'],
    additionalProperties: false,
  },
}

const TOOLS = [STATUS, LOGIN_START, LOGIN_SUBMIT]

class MethodError extends Error {
  code: number

  constructor(code: number, message: string) {
    super(message)
    this.code = code
  }
}

/** Answers MCP on `input` and `output`, one JSON message per line. */
export function serve(input: Readable, output: Writable, antigravity: Antigravity): void {
  const lines = createInterface({ input })
  const send = (message: unknown) => output.write(`${JSON.stringify(message)}\n`)

  const call = async (name: unknown, raw: unknown): Promise<unknown> => {
    switch (name) {
      case STATUS.name:
        return antigravity.status()
      case LOGIN_START.name:
        return antigravity.loginStart()
      case LOGIN_SUBMIT.name: {
        const args = (raw ?? {}) as { code?: unknown }
        return antigravity.loginSubmit(typeof args.code === 'string' ? args.code : '')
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
