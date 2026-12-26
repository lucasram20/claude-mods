import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { test, type TestContext } from 'node:test'
import { BRIDGE_VERSION, createAgentBridge } from '../core/bridge.ts'
import { serve } from '../claude/index.ts'

type Json = Record<string, unknown>

const FAKE_AGY = [process.execPath, join(import.meta.dirname, 'fixtures', 'fake-agy.mjs')] as const
const FAKE_KIRO = [process.execPath, join(import.meta.dirname, 'fixtures', 'fake-kiro.mjs')] as const
const FAKE_CLAUDE = [process.execPath, join(import.meta.dirname, 'fixtures', 'fake-claude.mjs')] as const
const FAKE_CODEX = [process.execPath, join(import.meta.dirname, 'fixtures', 'fake-codex.mjs')] as const

const EXPECTED_TOOLS = [
  'agy_status',
  'agy_login_start',
  'agy_login_submit',
  'agy_logout',
  'agy_run',
  'agy_sessions',
  'agy_close',
  'kiro_status',
  'kiro_login_start',
  'kiro_logout',
  'kiro_run',
  'kiro_sessions',
  'kiro_close',
  'codex_status',
  'codex_login_start',
  'codex_logout',
  'codex_run',
  'codex_sessions',
  'codex_close',
]

function openServer(context: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'agent-bridge-mcp-'))
  const profileDir = join(root, 'agy-profile')
  const kiroStateDir = join(root, 'kiro-state')
  const claudeStateDir = join(root, 'claude-state')
  const codexStateDir = join(root, 'codex-state')
  const workspaceDir = join(root, 'workspace')
  mkdirSync(kiroStateDir, { recursive: true })
  mkdirSync(claudeStateDir, { recursive: true })
  mkdirSync(codexStateDir, { recursive: true })
  mkdirSync(workspaceDir, { recursive: true })

  const bridge = createAgentBridge({
    antigravity: {
      command: FAKE_AGY,
      profileDir,
      env: { ...process.env },
      waits: { reply: 5_000, link: 5_000, signIn: 5_000, prompt: 10_000 },
    },
    kiro: {
      command: FAKE_KIRO,
      env: { ...process.env, FAKE_KIRO_STATE_DIR: kiroStateDir },
      waits: { probe: 5_000, reply: 5_000, loginStart: 5_000, loginFinish: 5_000, prompt: 10_000 },
    },
    claude: {
      command: FAKE_CLAUDE,
      env: { ...process.env, FAKE_CLAUDE_STATE_DIR: claudeStateDir },
      waits: { probe: 5_000, reply: 5_000, loginStart: 5_000, loginFinish: 5_000, prompt: 10_000 },
    },
    codex: {
      command: FAKE_CODEX,
      env: { ...process.env, FAKE_CODEX_STATE_DIR: codexStateDir },
      waits: { probe: 5_000, reply: 5_000, loginStart: 5_000, loginFinish: 5_000, prompt: 10_000 },
    },
  })

  const input = new PassThrough()
  const output = new PassThrough()
  const replies = new Map<number, Json>()
  let buffer = ''
  output.setEncoding('utf8')
  output.on('data', (chunk: string) => {
    buffer += chunk
    const lines = buffer.split('\n')
    buffer = lines.pop() ?? ''
    for (const line of lines) {
      if (line.trim()) {
        const message = JSON.parse(line) as Json
        replies.set(message.id as number, message)
      }
    }
  })
  serve(input, output, bridge)

  context.after(async () => {
    input.end()
    await bridge.closeAll()
    rmSync(root, { recursive: true, force: true })
  })

  const ask = async (id: number, method: string, params?: unknown) => {
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    for (let waited = 0; !replies.has(id) && waited < 10_000; waited += 10) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    assert.ok(replies.has(id), `no reply to ${method}`)
    return replies.get(id) as Json
  }

  return { bridge, input, workspaceDir, ask }
}

const toolText = (reply: Json) => (reply.result as { content: { text: string }[] }).content[0]?.text ?? ''

test('answers initialize with requested protocol version and unified bridge version', async (context) => {
  const { ask } = openServer(context)

  const known = await ask(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test' } })
  assert.equal((known.result as { protocolVersion: string }).protocolVersion, '2025-06-18')

  const newer = await ask(2, 'initialize', { protocolVersion: '2099-01-01', capabilities: {}, clientInfo: { name: 'test' } })
  assert.equal((newer.result as { protocolVersion: string }).protocolVersion, '2025-11-25')
  assert.deepEqual((newer.result as { serverInfo: unknown }).serverInfo, { name: 'agent-bridge', version: BRIDGE_VERSION })
})

test('lists all 19 unified Antigravity, Kiro and Codex MCP tools', async (context) => {
  const { ask } = openServer(context)

  const reply = await ask(1, 'tools/list')
  const tools = (reply.result as { tools: { name: string; inputSchema: Json }[] }).tools
  assert.deepEqual(
    tools.map((tool) => tool.name),
    EXPECTED_TOOLS,
  )
  assert.deepEqual(tools.find((t) => t.name === 'agy_login_submit')?.inputSchema.required, ['code'])
  assert.deepEqual(tools.find((t) => t.name === 'agy_run')?.inputSchema.required, ['prompt'])
  assert.deepEqual(tools.find((t) => t.name === 'kiro_run')?.inputSchema.required, ['prompt'])
  assert.deepEqual(tools.find((t) => t.name === 'codex_run')?.inputSchema.required, ['prompt'])
})

test('supports isolated Antigravity login, warm turns, denied headless permissions, sessions, close, and logout', async (context) => {
  const { ask, workspaceDir } = openServer(context)

  const before = JSON.parse(toolText(await ask(1, 'tools/call', { name: 'agy_status', arguments: {} }))) as {
    installed: boolean
    signedIn: boolean
  }
  assert.equal(before.installed, true)
  assert.equal(before.signedIn, false)

  const start = JSON.parse(toolText(await ask(2, 'tools/call', { name: 'agy_login_start', arguments: {} }))) as {
    url: string
  }
  assert.match(start.url, /accounts\.google\.com/)

  const bad = JSON.parse(toolText(await ask(3, 'tools/call', { name: 'agy_login_submit', arguments: { code: 'wrong' } }))) as {
    ok: boolean
  }
  assert.equal(bad.ok, false)

  await ask(4, 'tools/call', { name: 'agy_login_start', arguments: {} })
  const good = JSON.parse(
    toolText(await ask(5, 'tools/call', { name: 'agy_login_submit', arguments: { code: 'fake-auth-code' } })),
  ) as { ok: boolean }
  assert.equal(good.ok, true)

  const turn = JSON.parse(
    toolText(
      await ask(6, 'tools/call', {
        name: 'agy_run',
        arguments: {
          prompt: '__ASK_EXEC__',
          cwd: workspaceDir,
          model: 'gemini-4-carbon',
          effort: 'xhigh',
          permissionMode: 'supervised',
        },
      }),
    ),
  ) as {
    sessionId: string
    text: string
    deniedPermissionPrompts?: { title: string; kind: string }[]
  }
  assert.match(turn.text, /agy\[gemini-4-carbon\/xhigh\/cancelled\]: __ASK_EXEC__/)
  assert.equal(turn.deniedPermissionPrompts?.length, 1)

  const sessions = JSON.parse(toolText(await ask(7, 'tools/call', { name: 'agy_sessions', arguments: {} }))) as {
    sessions: { sessionId: string }[]
  }
  assert.equal(sessions.sessions.length, 1)
  assert.equal(sessions.sessions[0]?.sessionId, turn.sessionId)

  const closed = JSON.parse(
    toolText(await ask(8, 'tools/call', { name: 'agy_close', arguments: { sessionId: turn.sessionId } })),
  ) as { closed: boolean }
  assert.equal(closed.closed, true)

  const out = JSON.parse(toolText(await ask(9, 'tools/call', { name: 'agy_logout', arguments: {} }))) as { ok: boolean }
  assert.equal(out.ok, true)
})

test('supports Kiro login, claude-sonnet-5.6 effort levels, turns, sessions, close, and logout', async (context) => {
  const { ask, workspaceDir } = openServer(context)

  const start = JSON.parse(toolText(await ask(1, 'tools/call', { name: 'kiro_login_start', arguments: {} }))) as {
    url?: string
    userCode?: string
  }
  assert.equal(start.url, 'https://view.awsapps.com/start/#/device')
  assert.equal(start.userCode, 'ABCD-EFGH')

  // Wait for fake-kiro background device login to finish.
  let signedIn = false
  let status: {
    signedIn: boolean
    models?: { id: string; effortLevels?: string[]; defaultEffort?: string }[]
  } = { signedIn: false }
  for (let i = 0; i < 40; i += 1) {
    status = JSON.parse(toolText(await ask(10 + i, 'tools/call', { name: 'kiro_status', arguments: {} }))) as typeof status
    if (status.signedIn) {
      signedIn = true
      break
    }
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  assert.equal(signedIn, true)
  const sonnet56 = status.models?.find((m) => m.id === 'claude-sonnet-5.6')
  assert.deepEqual(sonnet56?.effortLevels, ['low', 'medium', 'high', 'xhigh', 'max'])
  assert.equal(sonnet56?.defaultEffort, 'medium')

  const turn = JSON.parse(
    toolText(
      await ask(100, 'tools/call', {
        name: 'kiro_run',
        arguments: {
          prompt: 'Inspect repo',
          cwd: workspaceDir,
          agent: 'reviewer',
          model: 'claude-sonnet-5.6',
          effort: 'xhigh',
          permissionMode: 'supervised',
        },
      }),
    ),
  ) as { sessionId: string; text: string }
  assert.match(turn.text, /agent=reviewer,model=claude-sonnet-5\.6,effort=xhigh,autopilot=off/)

  const sessions = JSON.parse(toolText(await ask(101, 'tools/call', { name: 'kiro_sessions', arguments: {} }))) as {
    sessions: { sessionId: string }[]
  }
  assert.equal(sessions.sessions.length, 1)

  const closeAll = JSON.parse(toolText(await ask(102, 'tools/call', { name: 'kiro_close', arguments: {} }))) as {
    closedAll: boolean
  }
  assert.equal(closeAll.closedAll, true)

  const out = JSON.parse(toolText(await ask(103, 'tools/call', { name: 'kiro_logout', arguments: {} }))) as { ok: boolean }
  assert.equal(out.ok, true)
})

test('supports Codex MCP tools (codex_status, login, warm host-mode turns, sessions, close, logout)', async (context) => {
  const { ask, workspaceDir } = openServer(context)

  const start = JSON.parse(
    toolText(await ask(1, 'tools/call', { name: 'codex_login_start', arguments: { deviceAuth: true } })),
  ) as { url?: string; userCode?: string }
  assert.equal(start.url, 'https://auth.openai.com/device')
  assert.equal(start.userCode, 'CODEX-1234')

  let signedIn = false
  for (let i = 0; i < 40; i += 1) {
    const status = JSON.parse(toolText(await ask(10 + i, 'tools/call', { name: 'codex_status', arguments: {} }))) as {
      signedIn: boolean
    }
    if (status.signedIn) {
      signedIn = true
      break
    }
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  assert.equal(signedIn, true)

  // Default permissionMode in MCP is `host` (non-blocking).
  const turn = JSON.parse(
    toolText(
      await ask(100, 'tools/call', {
        name: 'codex_run',
        arguments: {
          prompt: 'Inspect repo via Codex',
          cwd: workspaceDir,
          model: 'gpt-6-luna',
          effort: 'xhigh',
        },
      }),
    ),
  ) as { sessionId: string; text: string }
  assert.match(turn.text, /model=gpt-6-luna,effort=xhigh,policy=never/)

  const sessions = JSON.parse(toolText(await ask(101, 'tools/call', { name: 'codex_sessions', arguments: {} }))) as {
    sessions: { sessionId: string }[]
  }
  assert.equal(sessions.sessions.length, 1)

  const closed = JSON.parse(
    toolText(await ask(102, 'tools/call', { name: 'codex_close', arguments: { sessionId: turn.sessionId } })),
  ) as { closed: boolean }
  assert.equal(closed.closed, true)

  const out = JSON.parse(toolText(await ask(103, 'tools/call', { name: 'codex_logout', arguments: {} }))) as { ok: boolean }
  assert.equal(out.ok, true)
})

test('a failed tool call returns isError true, unknown tools/methods return -32601, and notifications get no reply', async (context) => {
  const { bridge, input, ask } = openServer(context)

  bridge.antigravity.status = () => Promise.reject(new Error('agy exploded'))
  const failed = await ask(1, 'tools/call', { name: 'agy_status', arguments: {} })
  assert.equal((failed.result as { isError: boolean }).isError, true)
  assert.equal(toolText(failed), 'agy exploded')

  const missingPrompt = await ask(2, 'tools/call', { name: 'agy_run', arguments: {} })
  assert.equal((missingPrompt.result as { isError: boolean }).isError, true)

  const code = (reply: Json) => (reply.error as { code?: number } | undefined)?.code
  assert.equal(code(await ask(3, 'tools/call', { name: 'nonexistent_tool' })), -32601)
  assert.equal(code(await ask(4, 'resources/list')), -32601)

  input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`)
  assert.deepEqual((await ask(5, 'ping')).result, {})
})
