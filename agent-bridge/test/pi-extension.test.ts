import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import {
  createPiExtension,
  PI_AGY_PROVIDER,
  PI_CLAUDE_PROVIDER,
  PI_CODEX_PROVIDER,
  PI_KIRO_PROVIDER,
} from '../pi/index.ts'
import { extractLatestPiUserInput } from '../pi/stream.ts'
import {
  buildPiToolBlockPayload,
  PI_TOOL_BLOCK_CUSTOM_TYPE,
  renderPiToolBlocksMessage,
  type PiToolBlockDetails,
} from '../pi/tool-renderer.ts'
import type {
  PiCommandOptions,
  PiCustomMessage,
  PiExtensionAPI,
  PiExtensionContext,
  PiMessageRenderer,
  PiProviderConfig,
  PiTheme,
} from '../pi/types.ts'

const FAKE_AGY = [process.execPath, join(import.meta.dirname, 'fixtures', 'fake-agy.mjs')] as const
const FAKE_KIRO = [process.execPath, join(import.meta.dirname, 'fixtures', 'fake-kiro.mjs')] as const
const FAKE_CLAUDE = [process.execPath, join(import.meta.dirname, 'fixtures', 'fake-claude.mjs')] as const
const FAKE_CODEX = [process.execPath, join(import.meta.dirname, 'fixtures', 'fake-codex.mjs')] as const

function setupPi(context: TestContext, opts: { initialState?: Record<string, unknown> } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'agent-bridge-pi-'))
  const profileDir = join(root, 'agy-profile')
  const kiroStateDir = join(root, 'kiro-state')
  const claudeStateDir = join(root, 'claude-state')
  const codexStateDir = join(root, 'codex-state')
  const workspaceDir = join(root, 'workspace')
  const stateFile = join(root, 'pi-state.json')
  mkdirSync(kiroStateDir, { recursive: true })
  mkdirSync(claudeStateDir, { recursive: true })
  mkdirSync(codexStateDir, { recursive: true })
  mkdirSync(workspaceDir, { recursive: true })
  if (opts.initialState) {
    writeFileSync(stateFile, JSON.stringify(opts.initialState, null, 2), 'utf8')
  }

  const providers = new Map<string, PiProviderConfig>()
  const commands = new Map<string, PiCommandOptions>()
  const renderers = new Map<string, PiMessageRenderer<unknown>>()
  const messages: { message: PiCustomMessage; triggerTurn?: boolean }[] = []
  const widgets: { key: string; content: string[] | undefined }[] = []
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
    registerMessageRenderer: (customType, renderer) => {
      renderers.set(customType, renderer as PiMessageRenderer<unknown>)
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
      setWidget: (key, content) => {
        widgets.push({ key, content })
      },
    },
  })

  return {
    stateFile,
    providers,
    commands,
    renderers,
    messages,
    widgets,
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

test('Pi extension registers agy-acp, kiro-acp, claude-acp and codex-acp as first-class model providers and native UI commands', (context) => {
  const { providers, commands } = setupPi(context)

  assert.deepEqual(
    [...providers.keys()].sort(),
    [PI_AGY_PROVIDER, PI_CLAUDE_PROVIDER, PI_CODEX_PROVIDER, PI_KIRO_PROVIDER],
  )
  assert.deepEqual([...commands.keys()].sort(), [
    'agent-bridge',
    'agy',
    'agy-login',
    'agy-logout',
    'claude',
    'claude-login',
    'claude-logout',
    'codex',
    'codex-login',
    'codex-logout',
    'kiro',
    'kiro-login',
    'kiro-logout',
  ])
})

test('Pi migrates legacy auto-saved supervised permissionMode to host mode (stateVersion 2)', async (context) => {
  const { stateFile, commands, makeCtx } = setupPi(context, {
    initialState: { antigravity: [], kiro: [], claude: [], permissionMode: 'supervised' },
  })
  const ctx = makeCtx(true)
  await commands.get('agy-login')!.handler('', ctx)
  const migrated = JSON.parse(readFileSync(stateFile, 'utf8')) as { stateVersion?: number; permissionMode: string }
  assert.equal(migrated.stateVersion, 2)
  assert.equal(migrated.permissionMode, 'host')
})

test('Pi /agy-login, /kiro-login and /claude-login populate /model catalogs and stream turns natively via streamSimple', async (context) => {
  const { providers, commands, renderers, messages, widgets, startHandlers, makeCtx, setSelect } = setupPi(context)
  assert.equal(renderers.has(PI_TOOL_BLOCK_CUSTOM_TYPE), true)
  const ctx = makeCtx(true)
  for (const h of startHandlers) await h({ reason: 'startup' }, ctx)

  await commands.get('agy-login')!.handler('', ctx)
  const agyProvider = providers.get(PI_AGY_PROVIDER)!
  assert.deepEqual(
    agyProvider.models?.map((m) => m.id),
    ['gemini-helium', 'gemini-4-neon', 'gemini-4-carbon', 'claude-sonnet-5.5'],
  )
  const agyHelium = agyProvider.models?.[0]
  assert.equal(agyHelium?.thinkingLevelMap?.low, 'low')
  assert.equal(agyHelium?.thinkingLevelMap?.medium, 'medium')
  assert.equal(agyHelium?.thinkingLevelMap?.high, 'high')
  assert.equal(agyHelium?.thinkingLevelMap?.xhigh, 'xhigh')
  assert.equal(agyHelium?.contextWindow, 1_048_576)
  assert.equal(agyHelium?.maxTokens, 65_536)
  assert.deepEqual(agyHelium?.input, ['text', 'image'])
  assert.equal(agyProvider.models?.[1]?.thinkingLevelMap?.xhigh, 'xhigh')
  assert.equal(agyProvider.models?.[3]?.thinkingLevelMap?.xhigh, null)
  assert.equal(agyProvider.models?.[3]?.thinkingLevelMap?.medium, 'medium')

  await commands.get('kiro-login')!.handler('', ctx)
  const kiroProvider = providers.get(PI_KIRO_PROVIDER)!
  assert.deepEqual(
    kiroProvider.models?.map((m) => m.id),
    ['auto', 'claude-sonnet-5.6', 'claude-sonnet-5.5', 'claude-opus-5.5', 'claude-haiku-5.5'],
  )
  const kiroSonnet56 = kiroProvider.models?.find((m) => m.id === 'claude-sonnet-5.6')
  assert.equal(kiroSonnet56?.reasoning, true)
  assert.equal(kiroSonnet56?.thinkingLevelMap?.max, 'max')
  assert.equal(kiroSonnet56?.contextWindow, 1_000_000)
  assert.deepEqual(kiroSonnet56?.input, ['text', 'image'])
  const kiroHaiku = kiroProvider.models?.find((m) => m.id === 'claude-haiku-5.5')
  assert.equal(kiroHaiku?.reasoning, true)
  assert.equal(kiroHaiku?.thinkingLevelMap?.max, 'max')
  assert.equal(kiroHaiku?.thinkingLevelMap?.off, null)
  assert.equal(kiroHaiku?.contextWindow, 500_000)

  // Default Pi permission mode is `host` (matches Pi's own permission model — no blocking prompts mid-turn).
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
  assert.equal(selectCalls, 0)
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
  assert.equal(agyThinking, 'Thinking on gemini-4-carbon')
  assert.equal(agyFinal.usage.input, 120)
  // Tool calls are emitted as dedicated Pi tool-block messages (not mixed into thinking blocks), and live widget clears.
  const agyToolMsg = messages.find((m) => m.message.customType === PI_TOOL_BLOCK_CUSTOM_TYPE)
  assert.ok(agyToolMsg, 'Expected structured agent-bridge-tools message after turn with tool calls')
  assert.equal(agyToolMsg.triggerTurn, false)
  const agyToolDetails = agyToolMsg.message.details as PiToolBlockDetails
  assert.equal(agyToolDetails.tools[0]?.normalized.toolName, 'read')
  assert.equal(agyToolDetails.tools[0]?.output, 'README lines: 42')
  assert.equal(widgets.at(-1)?.content, undefined, 'Live activity widget clears after turn finishes')

  // Stream a Kiro ACP v3 turn through Pi's provider streamSimple (host mode sets autopilot=on).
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
  assert.match(kiroText, /model=claude-sonnet-5\.5,effort=max,autopilot=on/)
  assert.equal(kiroThinking, 'Kiro thinking on claude-sonnet-5.5 (max)')
  const kiroToolMsgs = messages.filter((m) => m.message.customType === PI_TOOL_BLOCK_CUSTOM_TYPE)
  assert.equal(kiroToolMsgs.length, 2)
  const kiroDetails = kiroToolMsgs[1]?.message.details as PiToolBlockDetails
  assert.equal(kiroDetails.tools[0]?.output, 'Scanned 3 files')

  // Sign in to Claude Code via /claude-login and stream a turn through Pi's provider streamSimple.
  await commands.get('claude-login')!.handler('', ctx)
  const claudeProvider = providers.get(PI_CLAUDE_PROVIDER)!
  assert.deepEqual(
    claudeProvider.models?.map((m) => m.id),
    ['opus', 'sonnet', 'haiku', 'claude-haiku-4-5'],
  )
  const claudeSonnet = claudeProvider.models?.find((m) => m.id === 'sonnet')
  assert.equal(claudeSonnet?.reasoning, true)
  assert.equal(claudeSonnet?.thinkingLevelMap?.xhigh, 'xhigh')
  const claudeStream = claudeProvider.streamSimple!(
    { id: 'sonnet', api: PI_CLAUDE_PROVIDER, provider: PI_CLAUDE_PROVIDER },
    { messages: [{ role: 'user', content: 'Check tests' }] },
    { reasoning: 'xhigh', sessionId: 'pi-s1' },
  )
  const claudeFinal = await claudeStream.result()
  assert.equal(claudeFinal.stopReason, 'stop')
  const claudeText = claudeFinal.content
    .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
    .map((b) => b.text)
    .join('')
  const claudeThinking = claudeFinal.content
    .filter((b): b is { type: 'thinking'; thinking: string } => b.type === 'thinking')
    .map((b) => b.thinking)
    .join('')
  assert.match(claudeText, /model=sonnet,effort=xhigh,mode=manual/)
  assert.equal(claudeThinking, 'Claude thinking on sonnet (xhigh)')
  assert.equal(claudeFinal.usage.input, 150)
  const claudeToolMsgs = messages.filter((m) => m.message.customType === PI_TOOL_BLOCK_CUSTOM_TYPE)
  assert.equal(claudeToolMsgs.length, 3)
  const claudeDetails = claudeToolMsgs[2]?.message.details as PiToolBlockDetails
  assert.equal(claudeDetails.tools[0]?.output, 'README lines: 99')
  assert.equal(claudeDetails.todos?.[0]?.content, 'Check docs')

  // Sign in to Codex via /codex-login and stream a turn through Pi's provider streamSimple.
  await commands.get('codex-login')!.handler('', ctx)
  const codexProvider = providers.get(PI_CODEX_PROVIDER)!
  assert.deepEqual(
    codexProvider.models?.map((m) => m.id),
    ['larp-daybreak-red', 'gpt-6-luna', 'gpt-5.3-codex-spark'],
  )
  const codexStream = codexProvider.streamSimple!(
    { id: 'gpt-6-luna', api: PI_CODEX_PROVIDER, provider: PI_CODEX_PROVIDER },
    { messages: [{ role: 'user', content: 'Check codex in Pi' }] },
    { reasoning: 'xhigh', sessionId: 'pi-s1' },
  )
  const codexFinal = await codexStream.result()
  assert.equal(codexFinal.stopReason, 'stop')
  const codexText = codexFinal.content
    .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
    .map((b) => b.text)
    .join('')
  assert.match(codexText, /model=gpt-6-luna,effort=xhigh,policy=never/)

  // Disconnect all four providers via /agy-logout, /kiro-logout, /claude-logout, and /codex-logout.
  await commands.get('agy-logout')!.handler('', ctx)
  assert.equal(providers.get(PI_AGY_PROVIDER)?.models?.length, 0)
  await commands.get('kiro-logout')!.handler('', ctx)
  assert.equal(providers.get(PI_KIRO_PROVIDER)?.models?.length, 0)
  await commands.get('claude-logout')!.handler('', ctx)
  assert.equal(providers.get(PI_CLAUDE_PROVIDER)?.models?.length, 0)
  await commands.get('codex-logout')!.handler('', ctx)
  assert.equal(providers.get(PI_CODEX_PROVIDER)?.models?.length, 0)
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
  assert.equal(providers.get(PI_AGY_PROVIDER)?.models?.length, 4)
})

test('Pi custom tool-block renderer formats shell cards, explored read groups, generic tools, and todos cleanly', () => {
  const payload = buildPiToolBlockPayload(
    'antigravity',
    [
      {
        id: 'c1',
        name: 'run_command',
        kind: 'execute',
        title: 'echo hello',
        status: 'completed',
        input: { CommandLine: 'Get-Content README.md' },
        output: '# Demo project\nLine 2',
      },
      {
        id: 'c2',
        name: 'read_file',
        kind: 'read',
        title: 'Read a.ts',
        status: 'completed',
        input: { Path: '/repo/src/a.ts' },
      },
      {
        id: 'c3',
        name: 'read_file',
        kind: 'read',
        title: 'Read b.ts',
        status: 'completed',
        input: { Path: '/repo/src/b.ts' },
      },
      {
        id: 'c4',
        name: 'search',
        kind: 'other',
        title: 'search',
        status: 'completed',
        input: { query: 'session', limit: 100 },
        output: 'found 4 matches',
      },
    ],
    [{ content: 'Verify blocks', status: 'completed' }],
    '/repo',
  )

  const theme: PiTheme = {
    fg: (_c, t) => t,
    bg: (_c, t) => t,
    bold: (t) => t,
  }
  const comp = renderPiToolBlocksMessage(
    { customType: PI_TOOL_BLOCK_CUSTOM_TYPE, content: payload.content, display: true, details: payload.details },
    { expanded: false, outputPad: 1 },
    theme,
  )
  assert.ok(comp)
  const lines = comp.render(80)
  const joined = lines.join('\n')
  assert.match(joined, /- 1 command, 2 reads, 1 tool/)
  assert.match(joined, /\$ Get-Content README\.md/)
  assert.match(joined, /# Demo project/)
  assert.match(joined, /→ Explored: 2 reads/)
  assert.match(joined, /→ Read src[\\/]a\.ts/)
  assert.match(joined, /✓ search \[query=session, limit=100\]/)
  assert.match(joined, /# Todos/)
  assert.match(joined, /\[✓\] Verify blocks/)
  for (const line of lines) {
    assert.ok(line.length <= 80, `Line exceeded width 80: ${line.length} ("${line}")`)
  }
})

test('extracts base64 image attachments for Pi vision-capable models', () => {
  const parsed = extractLatestPiUserInput({
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Inspect this image' },
          { type: 'image', data: 'data:image/png;base64,aGVsbG8=', mimeType: 'image/png' },
        ],
      },
    ],
  })
  assert.equal(parsed.text, 'Inspect this image')
  assert.deepEqual(parsed.images, [{ data: 'aGVsbG8=', mimeType: 'image/png' }])
})
