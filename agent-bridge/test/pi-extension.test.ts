import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { createPiExtension, PI_AGY_PROVIDER, PI_KIRO_PROVIDER } from '../pi/index.ts'
import type {
  PiCommandOptions,
  PiCustomMessage,
  PiExtensionAPI,
  PiExtensionContext,
  PiProviderConfig,
} from '../pi/types.ts'

const FAKE_AGY = [process.execPath, join(import.meta.dirname, 'fixtures', 'fake-agy.mjs')] as const
const FAKE_KIRO = [process.execPath, join(import.meta.dirname, 'fixtures', 'fake-kiro.mjs')] as const

function setupPi(context: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'agent-bridge-pi-'))
  const profileDir = join(root, 'agy-profile')
  const kiroStateDir = join(root, 'kiro-state')
  const workspaceDir = join(root, 'workspace')
  const stateFile = join(root, 'pi-state.json')
  mkdirSync(kiroStateDir, { recursive: true })
  mkdirSync(workspaceDir, { recursive: true })

  const providers = new Map<string, PiProviderConfig>()
  const commands = new Map<string, PiCommandOptions>()
  const messages: { message: PiCustomMessage; triggerTurn?: boolean }[] = []
  const startHandlers: ((event: { reason?: string }, ctx: PiExtensionContext) => Promise<void> | void)[] = []
  const shutdownHandlers: (() => Promise<void> | void)[] = []
  const notices: string[] = []
  let selectChoice: (title: string, options: string[]) => string | undefined = (_title, options) => options[0]
  let inputAnswer: string | undefined = 'fake-auth-code'

  const api: PiExtensionAPI = {
    on: (event, handler) => {
      if (event === 'session_start') startHandlers.push(handler as never)
      else shutdownHandlers.push(handler as never)
      return () => undefined
    },
    registerProvider: (name, config) => {
      providers.set(name, config)
    },
    registerCommand: (name, options) => {
      commands.set(name, options)
    },
    sendMessage: (message, options) => {
      messages.push({ message, triggerTurn: options?.triggerTurn })
    },
  }

  const register = createPiExtension({
    autoProbe: false,
    stateFile,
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
      setStatus: () => undefined,
    },
  })

  return {
    providers,
    commands,
    messages,
    notices,
    startHandlers,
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

test('Pi extension registers agy-acp and kiro-acp as first-class model providers and native UI commands', (context) => {
  const { providers, commands } = setupPi(context)

  assert.deepEqual([...providers.keys()].sort(), [PI_AGY_PROVIDER, PI_KIRO_PROVIDER])
  assert.deepEqual([...commands.keys()].sort(), [
    'agent-bridge',
    'agy',
    'agy-login',
    'agy-logout',
    'kiro',
    'kiro-login',
    'kiro-logout',
  ])
})

test('Pi /agy-login and /kiro-login populate /model catalogs and stream turns natively via streamSimple', async (context) => {
  const { providers, commands, startHandlers, makeCtx, setSelect } = setupPi(context)
  const ctx = makeCtx(true)
  for (const h of startHandlers) await h({ reason: 'startup' }, ctx)

  await commands.get('agy-login')!.handler('', ctx)
  const agyProvider = providers.get(PI_AGY_PROVIDER)!
  assert.deepEqual(
    agyProvider.models?.map((m) => m.id),
    ['gemini-4-neon', 'gemini-4-carbon', 'claude-sonnet-5.5'],
  )
  assert.equal(agyProvider.models?.[0]?.thinkingLevelMap?.xhigh, 'xhigh')
  assert.equal(agyProvider.models?.[2]?.thinkingLevelMap?.xhigh, null)
  assert.equal(agyProvider.models?.[2]?.thinkingLevelMap?.medium, 'medium')

  await commands.get('kiro-login')!.handler('', ctx)
  const kiroProvider = providers.get(PI_KIRO_PROVIDER)!
  assert.deepEqual(
    kiroProvider.models?.map((m) => m.id),
    ['auto', 'claude-sonnet-5.5', 'claude-opus-5.5', 'claude-haiku-5.5'],
  )
  const kiroHaiku = kiroProvider.models?.find((m) => m.id === 'claude-haiku-5.5')
  assert.equal(kiroHaiku?.reasoning, true)
  assert.equal(kiroHaiku?.thinkingLevelMap?.max, 'max')
  assert.equal(kiroHaiku?.thinkingLevelMap?.off, null)
  assert.equal(kiroHaiku?.contextWindow, 500_000)

  // Stream an Antigravity turn through Pi's provider streamSimple with Shift+Tab reasoning effort + ctx.ui permission.
  let selectCalls = 0
  setSelect((_title, options) => {
    selectCalls += 1
    return options.find((opt) => opt.startsWith('Allow for rest of session'))
  })

  const agyStream = agyProvider.streamSimple!(
    { id: 'gemini-4-carbon', api: PI_AGY_PROVIDER, provider: PI_AGY_PROVIDER },
    { messages: [{ role: 'user', content: '__ASK_EXEC__' }] },
    { reasoning: 'xhigh', sessionId: 'pi-s1' },
  )
  const agyFinal = await agyStream.result()
  assert.equal(selectCalls, 1)
  assert.equal(agyFinal.stopReason, 'stop')
  const agyText = agyFinal.content
    .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
    .map((b) => b.text)
    .join('')
  const agyThinking = agyFinal.content
    .filter((b): b is { type: 'thinking'; thinking: string } => b.type === 'thinking')
    .map((b) => b.thinking)
    .join('')
  assert.match(agyText, /agy\[gemini-4-carbon\/xhigh\/allow_once\]: __ASK_EXEC__/)
  assert.match(agyThinking, /Thinking on gemini-4-carbon/)
  assert.match(agyThinking, /README lines: 42/)
  assert.equal(agyFinal.usage.input, 120)

  // Stream a Kiro ACP v3 turn through Pi's provider streamSimple.
  const kiroStream = kiroProvider.streamSimple!(
    { id: 'claude-sonnet-5.5', api: PI_KIRO_PROVIDER, provider: PI_KIRO_PROVIDER },
    { messages: [{ role: 'user', content: 'Review changes' }] },
    { reasoning: 'max', sessionId: 'pi-s1' },
  )
  const kiroFinal = await kiroStream.result()
  assert.equal(kiroFinal.stopReason, 'stop')
  const kiroText = kiroFinal.content
    .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
    .map((b) => b.text)
    .join('')
  const kiroThinking = kiroFinal.content
    .filter((b): b is { type: 'thinking'; thinking: string } => b.type === 'thinking')
    .map((b) => b.thinking)
    .join('')
  assert.match(kiroText, /model=claude-sonnet-5\.5,effort=max,autopilot=off/)
  assert.match(kiroThinking, /Kiro thinking on claude-sonnet-5\.5/)
  assert.match(kiroThinking, /Scanned 3 files/)

  // Disconnect both providers via /agy-logout and /kiro-logout.
  await commands.get('agy-logout')!.handler('', ctx)
  assert.equal(providers.get(PI_AGY_PROVIDER)?.models?.length, 0)
  await commands.get('kiro-logout')!.handler('', ctx)
  assert.equal(providers.get(PI_KIRO_PROVIDER)?.models?.length, 0)
})

test('Pi built-in /login oauth flow works for isolated Antigravity without storing real tokens', async (context) => {
  const { providers } = setupPi(context)
  const agy = providers.get(PI_AGY_PROVIDER)!

  const authUrls: string[] = []
  const creds = await agy.oauth!.login({
    onAuth: ({ url }) => authUrls.push(url),
    onDeviceCode: () => undefined,
    onPrompt: async () => 'fake-auth-code',
  })

  assert.equal(authUrls.length, 1)
  assert.match(authUrls[0] ?? '', /accounts\.google\.com/)
  assert.equal(creds.access, 'agy-acp-isolated')
  assert.equal(providers.get(PI_AGY_PROVIDER)?.models?.length, 3)
})
