import { expect, test } from 'claude-code/testing'

const jsonReply = (data: unknown, isError = false) => ({
  content: [{ type: 'text', text: JSON.stringify(data) }],
  isError,
})

const runCmd = (command: string, args = '') => ({
  command,
  args,
  origin: { kind: 'composer' as const },
  presentation: { isFullscreen: false, columns: 120 },
})

const KIRO_SIGNED_IN = {
  installed: true,
  signedIn: true,
  version: '3.10.1',
  account: 'user@example.com',
  models: [
    {
      id: 'claude-sonnet-5.6',
      effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
      defaultEffort: 'medium',
      contextWindow: 1_000_000,
    },
    {
      id: 'claude-opus-5.5',
      effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
      defaultEffort: 'medium',
      contextWindow: 1_000_000,
      input: ['text', 'image'],
    },
    {
      id: 'claude-opus-4.6',
      effortLevels: ['low', 'medium', 'high', 'max'],
      defaultEffort: 'high',
      contextWindow: 1_000_000,
      input: ['text', 'image'],
    },
  ],
  agents: [{ id: 'default' }, { id: 'reviewer' }],
}

const AGY_SIGNED_OUT = {
  installed: true,
  signedIn: false,
  version: '1.5.28',
  profileDir: '/home/u/.agent-bridge/antigravity',
}

const AGY_SIGNED_IN = {
  installed: true,
  signedIn: true,
  version: '1.5.28',
  profileDir: '/home/u/.agent-bridge/antigravity',
  models: [
    {
      id: 'gemini-helium',
      effortLevels: ['low', 'medium', 'high', 'xhigh'],
      defaultEffort: 'high',
      contextWindow: 1_048_576,
      maxOutputTokens: 65_536,
      input: ['text', 'image'],
    },
  ],
}

test('registers all 10 zero-token slash commands on session.start', async ($, on) => {
  const registered: string[] = []
  on('session.start', () => ({ cwd: '/repo' }))
  on('command.register', (_$, e) => {
    registered.push(e.name)
    return { value: { command: e.name } }
  })
  await $.session.start({ source: 'startup' })
  expect(registered.sort()).toEqual([
    'agent-bridge',
    'agy',
    'agy-login',
    'agy-logout',
    'codex',
    'codex-login',
    'codex-logout',
    'kiro',
    'kiro-login',
    'kiro-logout',
  ])
})

test('/kiro-login returns display-only model table with zero LLM tokens when signed in', async ($, on) => {
  const calls: string[] = []
  on('mcp.connect', () => ({ value: { isConnected: true, server: 'plugin:agent-bridge:agent-bridge' } }))
  on('mcp.call', (_$, e) => {
    calls.push(e.tool)
    if (e.tool === 'kiro_status') return { value: jsonReply(KIRO_SIGNED_IN) }
    throw new Error(`Unexpected tool ${e.tool}`)
  })

  const res = await $.command.run(runCmd('kiro-login'))
  expect(calls).toEqual(['kiro_status'])
  expect(res.isTextDisplayOnly).toBe(true)
  expect(res.text).toMatch(/claude-sonnet-5\.6/)
  expect(res.text).toMatch(/low, medium, high, xhigh, max/)
  expect(res.text).toMatch(/low, medium, high, max/)
  expect(res.text).toMatch(/medium/)
  expect(res.text).toMatch(/1M/)
})

test('/agy-login accepts direct code arg and displays Gemini Helium 1M/64K/vision specs', async ($, on) => {
  const calls: { tool: string; args: Record<string, unknown> }[] = []
  let signedIn = false
  on('mcp.connect', () => ({ value: { isConnected: true, server: 'plugin:agent-bridge:agent-bridge' } }))
  on('mcp.call', (_$, e) => {
    calls.push({ tool: e.tool, args: e.args })
    if (e.tool === 'agy_status') return { value: jsonReply(signedIn ? AGY_SIGNED_IN : AGY_SIGNED_OUT) }
    if (e.tool === 'agy_login_submit') {
      signedIn = e.args.code === 'secret-code'
      return { value: jsonReply({ ok: signedIn }) }
    }
    throw new Error(`Unexpected tool ${e.tool}`)
  })

  const res = await $.command.run(runCmd('agy-login', 'secret-code'))
  expect(res.isTextDisplayOnly).toBe(true)
  expect(res.text).toMatch(/Signed in to Google Antigravity/)
  expect(res.text).toMatch(/gemini-helium/)
  expect(res.text).toMatch(/low, medium, high, xhigh/)
  expect(res.text).toMatch(/\| 1M \| 64K \| yes \|/)
  expect(calls.map((c) => c.tool)).toEqual(['agy_login_submit', 'agy_status'])
  expect(calls[0]?.args.code).toBe('secret-code')
})

test('/agy-logout and /kiro-logout respect Cancel without signing out', async ($, on) => {
  const calls: string[] = []
  on('mcp.connect', () => ({ value: { isConnected: true, server: 'plugin:agent-bridge:agent-bridge' } }))
  on('mcp.call', (_$, e) => {
    calls.push(e.tool)
    return { value: jsonReply({ ok: true }) }
  })
  on('tool.call', { tool: 'AskUserQuestion' }, () => ({ result: { answer: 'Cancel' } } as never))

  const agy = await $.command.run(runCmd('agy-logout'))
  const kiro = await $.command.run(runCmd('kiro-logout'))
  expect(agy.isTextDisplayOnly).toBe(true)
  expect(kiro.isTextDisplayOnly).toBe(true)
  expect(agy.text).toMatch(/cancelled/i)
  expect(kiro.text).toMatch(/cancelled/i)
  expect(calls).toEqual([])
})

test('/kiro runs prompts directly through kiro_run with parsed flags and reports blocked permissions', async ($, on) => {
  let received: Record<string, unknown> = {}
  on('mcp.connect', () => ({ value: { isConnected: true, server: 'plugin:agent-bridge:agent-bridge' } }))
  on('mcp.call', (_$, e) => {
    if (e.tool === 'kiro_run') {
      received = e.args
      return {
        value: jsonReply({
          sessionId: 'kiro-1',
          model: 'claude-sonnet-5.6',
          effort: 'xhigh',
          text: 'All checks look clean.',
          deniedPermissionPrompts: [{ title: 'Write file', kind: 'edit' }],
        }),
      }
    }
    throw new Error(`Unexpected tool ${e.tool}`)
  })

  const res = await $.command.run(runCmd('kiro', '--model claude-sonnet-5.6 --effort xhigh review diff'))
  expect(received).toEqual({
    model: 'claude-sonnet-5.6',
    effort: 'xhigh',
    prompt: 'review diff',
    permissionMode: 'host',
  })
  expect(res.isTextDisplayOnly).toBe(true)
  expect(res.text).toMatch(/All checks look clean\./)
  expect(res.text).toMatch(/Write file \(edit\)/)
})

test('reports disconnected MCP server cleanly without crashing', async ($, on) => {
  on('mcp.connect', () => ({ value: { isConnected: false, reason: 'failed', message: 'not connected' } }))
  const res = await $.command.run(runCmd('kiro-login'))
  expect(res.isTextDisplayOnly).toBe(true)
  expect(res.text).toMatch(/not connected/i)
})
