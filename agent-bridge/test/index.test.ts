import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import type { Antigravity, AntigravityStatus } from '../server/antigravity.ts'
import { serve } from '../server/index.ts'

type Json = Record<string, unknown>

const SIGNED_OUT: AntigravityStatus = { installed: true, signedIn: false, profileDir: '/profile' }

class FakeAntigravity implements Antigravity {
  codes: string[] = []
  resets = 0

  status() {
    return Promise.resolve(SIGNED_OUT)
  }

  loginStart() {
    return Promise.resolve({ url: 'https://accounts.google.com/o/oauth2/auth?state=fake' })
  }

  loginSubmit(code: string) {
    this.codes.push(code)
    return Promise.resolve(code === 'fake-auth-code' ? { ok: true } : { ok: false, error: 'agy: refused' })
  }

  reset() {
    this.resets += 1
  }
}

/** A server on in-memory streams, with a helper that sends a request and waits for its reply. */
function open() {
  const antigravity = new FakeAntigravity()
  const input = new PassThrough()
  const output = new PassThrough()
  const replies = new Map<number, Json>()
  output.setEncoding('utf8')
  output.on('data', (chunk: string) => {
    for (const line of chunk.split('\n')) {
      if (line.trim()) {
        const message = JSON.parse(line) as Json
        replies.set(message.id as number, message)
      }
    }
  })
  serve(input, output, antigravity)

  const ask = async (id: number, method: string, params?: unknown) => {
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    for (let waited = 0; !replies.has(id) && waited < 2_000; waited += 10) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    assert.ok(replies.has(id), `no reply to ${method}`)
    return replies.get(id) as Json
  }
  return { antigravity, input, ask }
}

const toolText = (reply: Json) => ((reply.result as { content: { text: string }[] }).content[0]?.text ?? '')

test('answers initialize with the version the client asked for', async () => {
  const { ask } = open()

  const known = await ask(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test' } })
  assert.equal((known.result as { protocolVersion: string }).protocolVersion, '2025-06-18')

  const newer = await ask(2, 'initialize', { protocolVersion: '2099-01-01', capabilities: {}, clientInfo: { name: 'test' } })
  assert.equal((newer.result as { protocolVersion: string }).protocolVersion, '2025-11-25')
  assert.deepEqual((newer.result as { serverInfo: unknown }).serverInfo, { name: 'agent-bridge', version: '0.1.0' })
})

test('lists its tools', async () => {
  const { ask } = open()

  const reply = await ask(1, 'tools/list')
  const tools = (reply.result as { tools: { name: string; inputSchema: Json }[] }).tools
  assert.deepEqual(
    tools.map((tool) => tool.name),
    ['agy_status', 'agy_login_start', 'agy_login_submit'],
  )
  assert.deepEqual(tools[2]?.inputSchema.required, ['code'])
})

test('runs a tool and returns its result as text', async () => {
  const { ask, antigravity } = open()

  const status = await ask(1, 'tools/call', { name: 'agy_status', arguments: {} })
  assert.deepEqual(JSON.parse(toolText(status)), SIGNED_OUT)
  assert.equal((status.result as { isError: boolean }).isError, false)

  const refused = await ask(2, 'tools/call', { name: 'agy_login_submit', arguments: { code: 'wrong' } })
  assert.deepEqual(JSON.parse(toolText(refused)), { ok: false, error: 'agy: refused' })
  assert.equal((refused.result as { isError: boolean }).isError, false)
  assert.deepEqual(antigravity.codes, ['wrong'])
})

test('a failed tool call is an error result, not a dropped reply', async () => {
  const { ask, antigravity } = open()
  antigravity.status = () => Promise.reject(new Error('agy exploded'))

  const reply = await ask(1, 'tools/call', { name: 'agy_status', arguments: {} })
  assert.equal((reply.result as { isError: boolean }).isError, true)
  assert.equal(toolText(reply), 'agy exploded')
})

test('an unknown tool or method is a JSON-RPC error', async () => {
  const { ask } = open()

  const code = (reply: Json) => (reply.error as { code?: number } | undefined)?.code
  assert.equal(code(await ask(1, 'tools/call', { name: 'agy_logout' })), -32601)
  assert.equal(code(await ask(2, 'resources/list')), -32601)
})

test('notifications get no reply', async () => {
  const { ask, input } = open()

  input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`)
  assert.deepEqual((await ask(1, 'ping')).result, {})
})
