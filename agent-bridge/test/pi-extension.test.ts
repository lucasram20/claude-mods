import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { createPiExtension } from '../pi/index.ts'
import type {
  PiCommandOptions,
  PiCustomMessage,
  PiExtensionAPI,
  PiExtensionContext,
  PiToolDefinition,
  PiToolResult,
} from '../pi/types.ts'

const FAKE_AGY = [process.execPath, join(import.meta.dirname, 'fixtures', 'fake-agy.mjs')] as const
const FAKE_KIRO = [process.execPath, join(import.meta.dirname, 'fixtures', 'fake-kiro.mjs')] as const

function setupPi(context: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'agent-bridge-pi-'))
  const profileDir = join(root, 'agy-profile')
  const kiroStateDir = join(root, 'kiro-state')
  const workspaceDir = join(root, 'workspace')
  mkdirSync(kiroStateDir, { recursive: true })
  mkdirSync(workspaceDir, { recursive: true })

  const tools = new Map<string, PiToolDefinition>()
  const commands = new Map<string, PiCommandOptions>()
  const messages: { message: PiCustomMessage; triggerTurn?: boolean }[] = []
  const shutdownHandlers: (() => Promise<void> | void)[] = []
  const notices: string[] = []
  const statuses: (string | undefined)[] = []
  let selectChoice: (title: string, options: string[]) => string | undefined = (_title, options) => options[0]
  let inputAnswer: string | undefined = 'fake-auth-code'

  const api: PiExtensionAPI = {
    on: (_event, handler) => {
      shutdownHandlers.push(handler)
      return () => undefined
    },
    registerTool: (tool) => {
      tools.set(tool.name, tool)
    },
    registerCommand: (name, options) => {
      commands.set(name, options)
    },
    sendMessage: (message, options) => {
      messages.push({ message, triggerTurn: options?.triggerTurn })
    },
  }

  const register = createPiExtension({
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
    openBrowser: async () => undefined,
  })
  register(api)

  context.after(async () => {
    for (const handler of shutdownHandlers) await handler()
    rmSync(root, { recursive: true, force: true })
  })

  const makeCtx = (hasUI = true): PiExtensionContext => ({
    hasUI,
    cwd: workspaceDir,
    signal: undefined,
    ui: {
      select: async (title, options) => selectChoice(title, options),
      confirm: async () => true,
      input: async () => inputAnswer,
      notify: (message) => {
        notices.push(message)
      },
      setStatus: (_key, text) => {
        statuses.push(text)
      },
    },
  })

  return {
    tools,
    commands,
    messages,
    notices,
    statuses,
    shutdownHandlers,
    makeCtx,
    setSelect: (fn: (title: string, options: string[]) => string | undefined) => {
      selectChoice = fn
    },
    setInput: (value: string | undefined) => {
      inputAnswer = value
    },
  }
}

test('Pi extension registers agy and kiro tools and commands with JSON Schema parameters', (context) => {
  const { tools, commands } = setupPi(context)

  assert.deepEqual([...commands.keys()].sort(), ['agy', 'agy-login', 'kiro', 'kiro-login'])
  assert.deepEqual(
    [...tools.keys()].sort(),
    [
      'agy_login_start',
      'agy_login_submit',
      'agy_run',
      'agy_sessions',
      'agy_status',
      'kiro_login',
      'kiro_run',
      'kiro_sessions',
      'kiro_status',
    ],
  )
  assert.equal(tools.get('agy_run')?.parameters.type, 'object')
  assert.equal(tools.get('kiro_run')?.parameters.type, 'object')
})

test('Pi /agy-login and /kiro-login sign in interactively without triggering a host LLM turn', async (context) => {
  const { commands, messages, tools, makeCtx } = setupPi(context)
  const ctx = makeCtx(true)

  await commands.get('agy-login')!.handler('', ctx)
  const agyStatus = JSON.parse((await tools.get('agy_status')!.execute('c1', {}, undefined, undefined, ctx)).content[0]!.text) as {
    signedIn: boolean
  }
  assert.equal(agyStatus.signedIn, true)

  await commands.get('kiro-login')!.handler('', ctx)
  const kiroStatus = JSON.parse((await tools.get('kiro_status')!.execute('c2', {}, undefined, undefined, ctx)).content[0]!.text) as {
    signedIn: boolean
    account: string
  }
  assert.equal(kiroStatus.signedIn, true)
  assert.equal(kiroStatus.account, 'kiro-user@example.com')
  assert.ok(messages.every((entry) => entry.triggerTurn === false))
})

test('Pi tools stream progress, bridge ctx.ui permissions with session memory, and fail closed without UI', async (context) => {
  const { commands, tools, makeCtx, setSelect } = setupPi(context)
  const ctx = makeCtx(true)
  await commands.get('agy-login')!.handler('', ctx)

  let selectCalls = 0
  setSelect((_title, options) => {
    selectCalls += 1
    // Pick "Allow for rest of session"
    return options.find((opt) => opt.startsWith('Allow for rest of session'))
  })

  const updates: PiToolResult[] = []
  const first = await tools.get('agy_run')!.execute(
    'call-1',
    { prompt: '__ASK_EXEC__', model: 'gemini-4-carbon' },
    undefined,
    (partial) => updates.push(partial),
    ctx,
  )
  const firstPayload = JSON.parse(first.content[0]!.text) as { sessionId: string; text: string }
  assert.equal(selectCalls, 1)
  assert.match(firstPayload.text, /allow_once/)
  assert.ok(updates.length >= 1)

  // Second call on the same session reuses the session approval without re-prompting.
  const second = await tools.get('agy_run')!.execute(
    'call-2',
    { prompt: '__ASK_EXEC__', sessionId: firstPayload.sessionId },
    undefined,
    undefined,
    ctx,
  )
  const secondPayload = JSON.parse(second.content[0]!.text) as { text: string }
  assert.equal(selectCalls, 1)
  assert.match(secondPayload.text, /allow_once/)

  // Non-interactive mode (`hasUI: false`) denies supervised prompts cleanly without hanging.
  const headless = await tools.get('agy_run')!.execute(
    'call-3',
    { prompt: '__ASK_EXEC__', permissionMode: 'supervised' },
    undefined,
    undefined,
    makeCtx(false),
  )
  const headlessPayload = JSON.parse(headless.content[0]!.text) as { text: string }
  assert.match(headlessPayload.text, /reject_once/)
})

test('Pi direct /kiro command runs ACP v3 turns with triggerTurn: false and cleans up on session_shutdown', async (context) => {
  const { commands, messages, tools, shutdownHandlers, makeCtx } = setupPi(context)
  const ctx = makeCtx(true)
  await commands.get('kiro-login')!.handler('', ctx)
  messages.length = 0

  await commands.get('kiro')!.handler('--agent reviewer --model claude-sonnet-5.5 --mode full-access audit code', ctx)

  assert.equal(messages.length, 1)
  assert.equal(messages[0]?.triggerTurn, false)
  assert.match(messages[0]?.message.content ?? '', /kiro\[agent=reviewer,model=claude-sonnet-5\.5,effort=high,autopilot=on/)

  for (const handler of shutdownHandlers) await handler()
  const after = JSON.parse((await tools.get('kiro_sessions')!.execute('c3', {}, undefined, undefined, ctx)).content[0]!.text) as {
    sessions: unknown[]
  }
  assert.equal(after.sessions.length, 0)
})
