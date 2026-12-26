import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { LanguageModelV3, LanguageModelV3StreamPart } from '@ai-sdk/provider'
import type { Plugin } from '@opencode/plugin'
import type { Plugin as TuiPlugin } from '@opencode/plugin/tui'
import {
  AGY_PROVIDER_ID,
  AGY_SDK_PACKAGE,
  CLAUDE_PROVIDER_ID,
  CLAUDE_SDK_PACKAGE,
  CODEX_PROVIDER_ID,
  CODEX_SDK_PACKAGE,
  createOpenCodePlugin,
  KIRO_PROVIDER_ID,
  KIRO_SDK_PACKAGE,
} from '../opencode/index.ts'
import { mapOpenCodePermissionAction } from '../opencode/bridge-ui.ts'
import {
  buildColdSessionPrompt,
  extractPromptContent,
  HEADER_AGENT_ID,
  HEADER_REQUEST_KIND,
  HEADER_SESSION_ID,
  mapAcpFinishReason,
} from '../opencode/language-model.ts'
import { createOpenCodeTuiPlugin } from '../opencode/tui.ts'
import { normalizeAcpToolCall, normalizePlanTodos } from '../core/tool-normalize.ts'

const FAKE_AGY = [process.execPath, join(import.meta.dirname, 'fixtures', 'fake-agy.mjs')] as const
const FAKE_KIRO = [process.execPath, join(import.meta.dirname, 'fixtures', 'fake-kiro.mjs')] as const
const FAKE_CLAUDE = [process.execPath, join(import.meta.dirname, 'fixtures', 'fake-claude.mjs')] as const
const FAKE_CODEX = [process.execPath, join(import.meta.dirname, 'fixtures', 'fake-codex.mjs')] as const

async function collectStream(stream: ReadableStream<LanguageModelV3StreamPart>): Promise<LanguageModelV3StreamPart[]> {
  const parts: LanguageModelV3StreamPart[] = []
  const reader = stream.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    parts.push(value)
  }
  return parts
}

async function setupOpenCode(context: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'agent-bridge-oc-'))
  const profileDir = join(root, 'agy-profile')
  const kiroStateDir = join(root, 'kiro-state')
  const claudeStateDir = join(root, 'claude-state')
  const codexStateDir = join(root, 'codex-state')
  const workspaceDir = join(root, 'workspace')
  mkdirSync(kiroStateDir, { recursive: true })
  mkdirSync(claudeStateDir, { recursive: true })
  mkdirSync(codexStateDir, { recursive: true })
  mkdirSync(workspaceDir, { recursive: true })

  const storageMap = new Map<string, unknown>()
  let providerTransform: ((editor: { add: (entry: { info: { id: string; name: string }; models: { id: string }[] }) => void }) => void) | undefined
  let providers: { info: { id: string; name: string }; models: { id: string }[] }[] = []
  const sdkHooks: ((event: { package: string; sdk?: { languageModel: (id: string) => LanguageModelV3 } }) => void)[] = []
  let rpcHandlers: Record<string, (input: unknown, ctx: unknown) => Promise<unknown>> = {}
  const assertedPermissions: Record<string, unknown>[] = []
  const formCreateCalls: unknown[] = []

  const runProviderTransform = () => {
    providers = []
    providerTransform?.({
      add: (entry) => {
        providers.push(entry)
      },
    })
  }

  const ctx = {
    location: { directory: workspaceDir },
    storage: {
      get: async (key: string) => storageMap.get(key),
      set: async (key: string, value: unknown) => {
        storageMap.set(key, value)
      },
    },
    provider: {
      transform: async (fn: typeof providerTransform) => {
        providerTransform = fn
        runProviderTransform()
      },
      reload: async () => {
        runProviderTransform()
      },
    },
    aisdk: {
      hook: async (name: string, fn: (event: Record<string, unknown>) => void) => {
        if (name === 'sdk') sdkHooks.push(fn as never)
      },
    },
    session: {
      hook: async () => ({ dispose: async () => undefined }),
      form: {
        create: async (input: unknown) => {
          formCreateCalls.push(input)
          return { id: 'form-1' }
        },
        get: async () => ({ state: { status: 'answered', answer: { choice: 'opt_json' } } }),
        cancel: async () => undefined,
      },
    },
    permission: {
      assert: async (input: Record<string, unknown>) => {
        assertedPermissions.push(input)
      },
    },
    rpc: {
      register: async (_def: unknown, handlers: typeof rpcHandlers) => {
        rpcHandlers = handlers
        return { dispose: async () => undefined, events: { emit: async () => undefined } }
      },
    },
  } as unknown as Plugin.Context

  const plugin = createOpenCodePlugin({
    autoProbe: false,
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

  const cleanup = await plugin.setup(ctx)
  context.after(async () => {
    await cleanup?.()
    rmSync(root, { recursive: true, force: true })
  })

  const getLanguageModel = (pkg: string, modelId: string): LanguageModelV3 => {
    const evt: { package: string; sdk?: { languageModel: (id: string) => LanguageModelV3 } } = { package: pkg }
    for (const hook of sdkHooks) hook(evt)
    assert.ok(evt.sdk, `SDK hook did not provide languageModel for ${pkg}`)
    return evt.sdk.languageModel(modelId)
  }

  return {
    getProviders: () => providers,
    getRpc: () => rpcHandlers,
    getLanguageModel,
    assertedPermissions,
    formCreateCalls,
  }
}

test('OpenCode registers agy-acp, kiro-acp, claude-acp and codex-acp as first-class providers and delegates permissions natively', async (context) => {
  const { getProviders, getRpc, getLanguageModel, assertedPermissions, formCreateCalls } = await setupOpenCode(context)
  const rpc = getRpc()

  // Sign in to isolated Antigravity profile via RPC (triggers provider reload).
  const agyStart = (await rpc.agyLoginStart!({}, {})) as { ok: boolean; url: string }
  assert.equal(agyStart.ok, true)
  assert.match(agyStart.url, /accounts\.google\.com/)
  const agyDone = (await rpc.agyLoginSubmit!({ code: 'fake-auth-code' }, {})) as { ok: boolean; modelsCount: number }
  assert.equal(agyDone.ok, true)
  assert.equal(agyDone.modelsCount, 4)

  // Sign in to Kiro via RPC (triggers provider reload).
  const kiroStart = (await rpc.kiroLoginStart!({}, {})) as { ok: boolean; userCode: string }
  assert.equal(kiroStart.ok, true)
  assert.equal(kiroStart.userCode, 'ABCD-EFGH')
  const kiroDone = (await rpc.kiroLoginWait!({}, {})) as { ok: boolean; modelsCount: number }
  assert.equal(kiroDone.ok, true)
  assert.equal(kiroDone.modelsCount, 5)

  // Sign in to Claude Code via RPC (triggers provider reload).
  const claudeStart = (await rpc.claudeLoginStart!({}, {})) as { ok: boolean; url?: string }
  assert.equal(claudeStart.ok, true)
  assert.match(claudeStart.url ?? '', /claude\.ai\/oauth\/authorize/)
  const claudeDone = (await rpc.claudeLoginWait!({}, {})) as { ok: boolean; modelsCount: number }
  assert.equal(claudeDone.ok, true)
  assert.equal(claudeDone.modelsCount, 4)

  // Sign in to Codex via RPC (triggers provider reload).
  const codexStart = (await rpc.codexLoginStart!({}, {})) as { ok: boolean; url?: string }
  assert.equal(codexStart.ok, true)
  assert.match(codexStart.url ?? '', /auth\.openai\.com/)
  const codexDone = (await rpc.codexLoginWait!({}, {})) as { ok: boolean; modelsCount: number }
  assert.equal(codexDone.ok, true)
  assert.equal(codexDone.modelsCount, 3)

  assert.deepEqual(
    getProviders()
      .map((p) => p.info.id)
      .sort(),
    [AGY_PROVIDER_ID, CLAUDE_PROVIDER_ID, CODEX_PROVIDER_ID, KIRO_PROVIDER_ID],
  )
  const agyEntry = getProviders().find((p) => p.info.id === AGY_PROVIDER_ID) as
    | {
        models: {
          id: string
          variants?: { id: string }[]
          limit?: { context: number; output: number }
          capabilities?: { input: string[] }
        }[]
      }
    | undefined
  const agyHelium = agyEntry?.models.find((m) => m.id === 'gemini-helium')
  assert.deepEqual(
    agyHelium?.variants?.map((v) => v.id),
    ['low', 'medium', 'high', 'xhigh'],
  )
  assert.equal(agyHelium?.limit?.context, 1_048_576)
  assert.equal(agyHelium?.limit?.output, 65_536)
  assert.deepEqual(agyHelium?.capabilities?.input, ['text', 'image'])
  const kiroEntry = getProviders().find((p) => p.info.id === KIRO_PROVIDER_ID) as
    | {
        models: {
          id: string
          variants?: { id: string }[]
          limit?: { context: number }
          capabilities?: { input: string[] }
        }[]
      }
    | undefined
  const kiroSonnet56 = kiroEntry?.models.find((m) => m.id === 'claude-sonnet-5.6')
  assert.deepEqual(
    kiroSonnet56?.variants?.map((v) => v.id),
    ['low', 'medium', 'high', 'xhigh', 'max'],
  )
  assert.equal(kiroSonnet56?.limit?.context, 1_000_000)
  assert.deepEqual(kiroSonnet56?.capabilities?.input, ['text', 'image'])
  const kiroHaiku = kiroEntry?.models.find((m) => m.id === 'claude-haiku-5.5')
  assert.deepEqual(
    kiroHaiku?.variants?.map((v) => v.id),
    ['low', 'medium', 'high', 'xhigh', 'max'],
  )
  assert.equal(kiroHaiku?.limit?.context, 500_000)

  // Stream a primary Antigravity turn using OpenCode's LanguageModelV3 interface.
  const agyModel = getLanguageModel(AGY_SDK_PACKAGE, 'gemini-4-carbon')
  const agyRes = await agyModel.doStream({
    prompt: [{ role: 'user', content: [{ type: 'text', text: '__ASK_EXEC__' }] }],
    headers: { [HEADER_SESSION_ID]: 'oc-thread-1', [HEADER_REQUEST_KIND]: 'primary' },
    providerOptions: { [AGY_PROVIDER_ID]: { effort: 'xhigh' } },
  })
  const agyParts = await collectStream(agyRes.stream)
  const agyText = agyParts
    .filter((p): p is Extract<LanguageModelV3StreamPart, { type: 'text-delta' }> => p.type === 'text-delta')
    .map((p) => p.delta)
    .join('')
  const agyReasoning = agyParts
    .filter((p): p is Extract<LanguageModelV3StreamPart, { type: 'reasoning-delta' }> => p.type === 'reasoning-delta')
    .map((p) => p.delta)
    .join('')
  const agyToolCalls = agyParts.filter((p): p is Extract<LanguageModelV3StreamPart, { type: 'tool-call' }> => p.type === 'tool-call')
  const agyToolResults = agyParts.filter(
    (p): p is Extract<LanguageModelV3StreamPart, { type: 'tool-result' }> => p.type === 'tool-result',
  )
  const agyFinish = agyParts.find((p): p is Extract<LanguageModelV3StreamPart, { type: 'finish' }> => p.type === 'finish')
  assert.equal(assertedPermissions.length, 1)
  assert.equal(assertedPermissions[0]?.action, 'bash')
  assert.match(agyText, /agy\[gemini-4-carbon\/xhigh\/allow_once\]: __ASK_EXEC__/)
  assert.equal(agyReasoning, 'Thinking on gemini-4-carbon')
  assert.equal(agyToolCalls.length, 1)
  assert.equal(agyToolCalls[0]?.providerExecuted, true)
  assert.equal(agyToolCalls[0]?.toolName, 'read')
  assert.deepEqual(JSON.parse(agyToolCalls[0]?.input ?? '{}'), { path: 'README.md' })
  assert.equal(agyToolResults.length, 1)
  assert.deepEqual(agyToolResults[0]?.result, { type: 'text', value: 'README lines: 42' })
  assert.equal(agyFinish?.usage.inputTokens.total, 120)
  assert.equal(agyFinish?.usage.outputTokens.reasoning, 15)

  // OpenCode Plan agent automatically drops Antigravity to read-only (denies edits without prompting).
  const planRes = await agyModel.doStream({
    prompt: [{ role: 'user', content: [{ type: 'text', text: '__ASK_EDIT__' }] }],
    headers: { [HEADER_SESSION_ID]: 'oc-thread-plan', [HEADER_REQUEST_KIND]: 'primary', [HEADER_AGENT_ID]: 'plan' },
  })
  const planText = (await collectStream(planRes.stream))
    .filter((p): p is Extract<LanguageModelV3StreamPart, { type: 'text-delta' }> => p.type === 'text-delta')
    .map((p) => p.delta)
    .join('')
  assert.match(planText, /reject_once/)
  assert.equal(assertedPermissions.length, 1)

  // Stream a primary Kiro ACP v3 turn with selected agent & effort; default host mode sets autopilot=on,
  // and even if Kiro emits turn_approval, OpenCode routes it through native ctx.permission.assert (NOT form.create!).
  await rpc.setKiroAgent!({ agent: 'reviewer' }, {})
  const kiroModel = getLanguageModel(KIRO_SDK_PACKAGE, 'claude-sonnet-5.5')
  const kiroRes = await kiroModel.doStream({
    prompt: [{ role: 'user', content: [{ type: 'text', text: '__TURN_REVIEW__' }] }],
    headers: { [HEADER_SESSION_ID]: 'oc-thread-1', [HEADER_REQUEST_KIND]: 'primary', [HEADER_AGENT_ID]: 'build' },
    providerOptions: { [KIRO_PROVIDER_ID]: { effort: 'max' } },
  })
  const kiroParts = await collectStream(kiroRes.stream)
  const kiroText = kiroParts
    .filter((p): p is Extract<LanguageModelV3StreamPart, { type: 'text-delta' }> => p.type === 'text-delta')
    .map((p) => p.delta)
    .join('')
  const kiroReasoning = kiroParts
    .filter((p): p is Extract<LanguageModelV3StreamPart, { type: 'reasoning-delta' }> => p.type === 'reasoning-delta')
    .map((p) => p.delta)
    .join('')
  const kiroToolResults = kiroParts.filter(
    (p): p is Extract<LanguageModelV3StreamPart, { type: 'tool-result' }> => p.type === 'tool-result',
  )
  assert.match(kiroText, /agent=reviewer,model=claude-sonnet-5\.5,effort=max,autopilot=on,perm=accept_changes/)
  assert.equal(kiroReasoning, 'Kiro thinking on claude-sonnet-5.5 (max)')
  assert.deepEqual(kiroToolResults[0]?.result, { type: 'text', value: 'Scanned 3 files' })
  assert.equal(formCreateCalls.length, 0, 'Kiro turn_approval must NEVER hang on invisible session.form.create')
  assert.equal(assertedPermissions.length, 2)
  assert.equal(assertedPermissions[1]?.action, 'edit')

  // Stream a primary Codex turn via codex-acp.
  const codexModel = getLanguageModel(CODEX_SDK_PACKAGE, 'gpt-6-luna')
  const codexRes = await codexModel.doStream({
    prompt: [{ role: 'user', content: [{ type: 'text', text: 'Check codex' }] }],
    headers: { [HEADER_SESSION_ID]: 'oc-thread-1', [HEADER_REQUEST_KIND]: 'primary', [HEADER_AGENT_ID]: 'build' },
    providerOptions: { [CODEX_PROVIDER_ID]: { effort: 'ultra' } },
  })
  const codexParts = await collectStream(codexRes.stream)
  const codexText = codexParts
    .filter((p): p is Extract<LanguageModelV3StreamPart, { type: 'text-delta' }> => p.type === 'text-delta')
    .map((p) => p.delta)
    .join('')
  assert.match(codexText, /model=gpt-6-luna,effort=ultra,policy=on-request/)

  // Stream a primary Claude Code turn with thinking, tool result, TodoWrite, and token usage.
  const claudeModel = getLanguageModel(CLAUDE_SDK_PACKAGE, 'sonnet')
  const claudeRes = await claudeModel.doStream({
    prompt: [{ role: 'user', content: [{ type: 'text', text: 'Run checks' }] }],
    headers: { [HEADER_SESSION_ID]: 'oc-thread-1', [HEADER_REQUEST_KIND]: 'primary' },
    providerOptions: { [CLAUDE_PROVIDER_ID]: { effort: 'xhigh' } },
  })
  const claudeParts = await collectStream(claudeRes.stream)
  const claudeText = claudeParts
    .filter((p): p is Extract<LanguageModelV3StreamPart, { type: 'text-delta' }> => p.type === 'text-delta')
    .map((p) => p.delta)
    .join('')
  const claudeReasoning = claudeParts
    .filter((p): p is Extract<LanguageModelV3StreamPart, { type: 'reasoning-delta' }> => p.type === 'reasoning-delta')
    .map((p) => p.delta)
    .join('')
  const claudeToolCalls = claudeParts.filter(
    (p): p is Extract<LanguageModelV3StreamPart, { type: 'tool-call' }> => p.type === 'tool-call',
  )
  const claudeToolResults = claudeParts.filter(
    (p): p is Extract<LanguageModelV3StreamPart, { type: 'tool-result' }> => p.type === 'tool-result',
  )
  const claudeFinish = claudeParts.find((p): p is Extract<LanguageModelV3StreamPart, { type: 'finish' }> => p.type === 'finish')
  assert.match(claudeText, /model=sonnet,effort=xhigh,mode=manual/)
  assert.equal(claudeReasoning, 'Claude thinking on sonnet (xhigh)')
  assert.ok(claudeToolCalls.some((c) => c.toolName === 'read'))
  assert.ok(claudeToolCalls.some((c) => c.toolName === 'todowrite'))
  assert.deepEqual(
    claudeToolResults.find((r) => r.toolName === 'read')?.result,
    { type: 'text', value: 'README lines: 99' },
  )
  assert.equal(claudeFinish?.usage.inputTokens.total, 150)

  // Disconnecting all four accounts removes them from OpenCode's registered providers.
  const agyOut = (await rpc.agyLogout!({}, {})) as { ok: boolean }
  assert.equal(agyOut.ok, true)
  assert.deepEqual(
    getProviders()
      .map((p) => p.info.id)
      .sort(),
    [CLAUDE_PROVIDER_ID, CODEX_PROVIDER_ID, KIRO_PROVIDER_ID],
  )
  const kiroOut = (await rpc.kiroLogout!({}, {})) as { ok: boolean }
  assert.equal(kiroOut.ok, true)
  assert.deepEqual(
    getProviders()
      .map((p) => p.info.id)
      .sort(),
    [CLAUDE_PROVIDER_ID, CODEX_PROVIDER_ID],
  )
  const claudeOut = (await rpc.claudeLogout!({}, {})) as { ok: boolean }
  assert.equal(claudeOut.ok, true)
  assert.deepEqual(
    getProviders().map((p) => p.info.id),
    [CODEX_PROVIDER_ID],
  )
  const codexOut = (await rpc.codexLogout!({}, {})) as { ok: boolean }
  assert.equal(codexOut.ok, true)
  assert.deepEqual(getProviders(), [])
})

test('mapOpenCodePermissionAction maps ACP prompt kinds to OpenCode native permission actions', () => {
  assert.equal(
    mapOpenCodePermissionAction({
      provider: 'kiro',
      sessionId: 's1',
      kind: 'other',
      title: 'Review changes',
      isUserQuestion: false,
      isTurnReview: true,
      options: [],
    }),
    'edit',
  )
  assert.equal(
    mapOpenCodePermissionAction({
      provider: 'antigravity',
      sessionId: 's1',
      kind: 'execute',
      title: 'Run shell',
      isUserQuestion: false,
      isTurnReview: false,
      options: [],
    }),
    'bash',
  )
  assert.equal(
    mapOpenCodePermissionAction({
      provider: 'antigravity',
      sessionId: 's1',
      kind: 'fetch',
      title: 'Fetch URL',
      isUserQuestion: false,
      isTurnReview: false,
      options: [],
    }),
    'webfetch',
  )
})

test('OpenCode TUI plugin runs native dialog.prompt for /agy-login, /kiro-login and /claude-login over RPC', async (context) => {
  const { getRpc } = await setupOpenCode(context)
  const serverRpc = getRpc()

  const registeredCommands = new Map<string, () => void | Promise<void>>()
  const toasts: { title?: string; message: string; variant?: string }[] = []
  const promptCalls: { title: string; description?: string }[] = []

  const tuiCtx = {
    location: undefined,
    client: {
      rpc: () =>
        new Proxy(
          {},
          {
            get: (_target, prop: string) => (input: unknown) => serverRpc[prop]!(input, {}),
          },
        ),
    },
    ui: {
      toast: {
        show: (opts: { title?: string; message: string; variant?: string }) => {
          toasts.push(opts)
        },
      },
      dialog: {
        prompt: async (opts: { title: string; description?: string }) => {
          promptCalls.push(opts)
          return 'fake-auth-code'
        },
        confirm: async () => true,
        alert: async () => undefined,
        select: async () => undefined,
      },
    },
    keymap: {
      layer: (factory: () => { commands?: { slash?: { name: string }; run: () => void | Promise<void> }[] }) => {
        for (const cmd of factory().commands ?? []) {
          if (cmd.slash?.name) registeredCommands.set(cmd.slash.name, cmd.run)
        }
      },
    },
  } as unknown as TuiPlugin.Context

  const tui = createOpenCodeTuiPlugin()
  await tui.setup(tuiCtx)

  assert.deepEqual([...registeredCommands.keys()].sort(), [
    'agent-bridge',
    'agy-login',
    'agy-logout',
    'claude-login',
    'claude-logout',
    'codex-login',
    'codex-logout',
    'kiro-login',
    'kiro-logout',
  ])

  // Trigger /agy-login in TUI -> opens native dialog.prompt with URL and submits pasted code.
  registeredCommands.get('agy-login')!()
  for (let i = 0; i < 160 && !toasts.some((t) => /4 models added/.test(t.message)); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  assert.equal(promptCalls.length, 1)
  assert.match(promptCalls[0]?.description ?? '', /Paste the authorization code/i)
  assert.ok((promptCalls[0]?.description?.length ?? 0) < 200, 'dialog description stays compact so the input field is never pushed off-screen')
  assert.ok(toasts.some((t) => t.variant === 'success' && /4 models added/.test(t.message)))

  // Trigger /kiro-login in TUI -> runs device flow and loads kiro-acp models.
  registeredCommands.get('kiro-login')!()
  for (let i = 0; i < 160 && !toasts.some((t) => /kiro-acp/.test(t.message)); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  assert.ok(toasts.some((t) => t.variant === 'success' && /kiro-acp/.test(t.message)))

  // Trigger /claude-login in TUI -> opens Claude auth flow and loads claude-acp models.
  registeredCommands.get('claude-login')!()
  for (let i = 0; i < 160 && !toasts.some((t) => /claude-acp/.test(t.message)); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  assert.ok(toasts.some((t) => t.variant === 'success' && /claude-acp/.test(t.message)))

  // Trigger /codex-login in TUI -> opens Codex auth flow and loads codex-acp models.
  registeredCommands.get('codex-login')!()
  for (let i = 0; i < 160 && !toasts.some((t) => /codex-acp/.test(t.message)); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  assert.ok(toasts.some((t) => t.variant === 'success' && /codex-acp/.test(t.message)))

  // Trigger /agy-logout, /kiro-logout, /claude-logout, and /codex-logout in TUI -> disconnects all accounts.
  registeredCommands.get('agy-logout')!()
  for (let i = 0; i < 160 && !toasts.some((t) => /Antigravity Disconnected/.test(t.title ?? '')); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  assert.ok(toasts.some((t) => t.title === 'Antigravity Disconnected'))

  registeredCommands.get('kiro-logout')!()
  for (let i = 0; i < 160 && !toasts.some((t) => /Kiro Disconnected/.test(t.title ?? '')); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  assert.ok(toasts.some((t) => t.title === 'Kiro Disconnected'))

  registeredCommands.get('claude-logout')!()
  for (let i = 0; i < 160 && !toasts.some((t) => /Claude Code Disconnected/.test(t.title ?? '')); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  assert.ok(toasts.some((t) => t.title === 'Claude Code Disconnected'))

  registeredCommands.get('codex-logout')!()
  for (let i = 0; i < 160 && !toasts.some((t) => /Codex Disconnected/.test(t.title ?? '')); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  assert.ok(toasts.some((t) => t.title === 'Codex Disconnected'))
})

test('normalizes real Antigravity and Kiro ACP tool calls into native OpenCode tool schemas', () => {
  // Real Antigravity read_file with capitalized Path and leading Windows slash.
  const agyRead = normalizeAcpToolCall({
    name: 'read_file',
    kind: 'read',
    title: 'File /C:/Users/demo/README.md',
    input: { Path: '/C:/Users/demo/README.md', StartLine: 1, EndLine: 40 },
    locations: ['/C:/Users/demo/README.md'],
  })
  assert.equal(agyRead.toolName, 'read')
  assert.deepEqual(agyRead.input, { path: 'C:/Users/demo/README.md', offset: 1, limit: 40 })

  // Real Kiro read_file with null offset/limit (must drop nulls so OpenCode does not render `:1-`).
  const kiroRead = normalizeAcpToolCall({
    kind: 'read',
    title: 'Read File',
    input: { path: 'C:\\repo\\package.json', offset: null, limit: null },
    locations: ['C:\\repo\\package.json'],
  })
  assert.equal(kiroRead.toolName, 'read')
  assert.deepEqual(kiroRead.input, { path: 'C:\\repo\\package.json' })

  // Real Antigravity run_command with CommandLine + noisy internal fields -> native OpenCode `shell`.
  const agyShell = normalizeAcpToolCall(
    {
      name: 'run_command',
      kind: 'execute',
      title: 'echo hello-bridge',
      input: { CommandLine: 'echo hello-bridge', WaitMsBeforeAsync: 5000, toolSummary: 'Echo' },
    },
    'C:\\repo',
  )
  assert.equal(agyShell.toolName, 'shell')
  assert.deepEqual(agyShell.input, { command: 'echo hello-bridge' })

  // Real Kiro execute with matching cwd omits redundant workdir.
  const kiroShell = normalizeAcpToolCall(
    {
      kind: 'execute',
      title: 'Run echo hello-bridge in shell',
      input: { command: 'echo hello-bridge', cwd: 'C:\\repo', run_in_background: false },
    },
    'C:\\repo',
  )
  assert.equal(kiroShell.toolName, 'shell')
  assert.deepEqual(kiroShell.input, { command: 'echo hello-bridge' })

  // Search / grep / glob / write / edit / generic MCP tools.
  const grep = normalizeAcpToolCall({
    name: 'grep_search',
    kind: 'search',
    title: 'Search BRIDGE_VERSION',
    input: { Query: 'BRIDGE_VERSION', SearchPath: 'agent-bridge' },
  })
  assert.equal(grep.toolName, 'grep')
  assert.deepEqual(grep.input, { pattern: 'BRIDGE_VERSION', path: 'agent-bridge' })

  const write = normalizeAcpToolCall({
    name: 'write_to_file',
    kind: 'edit',
    title: 'Write foo.ts',
    input: { TargetFile: 'src/foo.ts', CodeContent: 'export const x = 1\n' },
  })
  assert.equal(write.toolName, 'write')
  assert.deepEqual(write.input, { path: 'src/foo.ts', content: 'export const x = 1\n' })

  const generic = normalizeAcpToolCall({
    name: 'search',
    kind: 'other',
    title: 'search',
    input: { query: 'session', limit: 100, run_in_background: false, empty: null },
  })
  assert.equal(generic.toolName, 'search')
  assert.deepEqual(generic.input, { query: 'session', limit: 100 })

  // ACP plan -> OpenCode todowrite schema.
  assert.deepEqual(
    normalizePlanTodos([
      { content: 'Inspect files', status: 'done' },
      { content: 'Patch bridge', status: 'in-progress' },
      { content: 'Run tests', status: 'pending' },
    ]),
    [
      { content: 'Inspect files', status: 'completed' },
      { content: 'Patch bridge', status: 'in_progress' },
      { content: 'Run tests', status: 'pending' },
    ],
  )
})

test('extracts base64 image attachments for OpenCode vision-capable models', () => {
  const bytes = new Uint8Array([137, 80, 78, 71])
  const parsed = extractPromptContent(
    [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'What is in this screenshot?' },
          { type: 'file', data: bytes, mediaType: 'image/png', filename: 'shot.png' },
        ],
      },
    ],
    false,
  )
  assert.equal(parsed.text, 'What is in this screenshot?')
  assert.deepEqual(parsed.images, [
    { data: Buffer.from(bytes).toString('base64'), mimeType: 'image/png', filename: 'shot.png' },
  ])
})

test('never maps ACP stop reasons to OpenCode-fatal "other" finishReason', () => {
  for (const reason of ['end_turn', 'stop', 'cancelled', 'canceled', 'abort', 'aborted', 'mystery_reason', '']) {
    const mapped = mapAcpFinishReason(reason)
    assert.equal(mapped.unified, 'stop', `expected stop for ${reason}`)
  }
  assert.equal(mapAcpFinishReason('max_tokens').unified, 'length')
  assert.equal(mapAcpFinishReason('max_turn_requests').unified, 'length')
  assert.equal(mapAcpFinishReason('refusal').unified, 'content-filter')
})

test('builds bounded prior-conversation recap for cold OpenCode sessions and recovers transparently from closed warm sessions', async (context) => {
  // Single-turn prompt needs no recap.
  assert.equal(
    buildColdSessionPrompt([{ role: 'user', content: [{ type: 'text', text: 'hello' }] }], 'hello'),
    undefined,
  )
  // Multi-turn prompt builds a bounded recap so "continue please" retains prior context.
  const recap = buildColdSessionPrompt(
    [
      { role: 'user', content: [{ type: 'text', text: 'Build hillside-house-dawn pixel art' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'Wrote DECISIONS.md and scene/kit.js' }] },
      { role: 'user', content: [{ type: 'text', text: 'continue please' }] },
    ],
    'continue please',
  )
  assert.match(recap ?? '', /<previous_conversation_context>/)
  assert.match(recap ?? '', /Wrote DECISIONS\.md and scene\/kit\.js/)
  assert.match(recap ?? '', /continue please$/)

  // Closing Kiro sessions mid-thread transparently recovers on the next OpenCode turn.
  const { getRpc, getLanguageModel } = await setupOpenCode(context)
  const rpc = getRpc()
  await rpc.kiroLoginStart!({}, {})
  await rpc.kiroLoginWait!({}, {})
  const kiroModel = getLanguageModel(KIRO_SDK_PACKAGE, 'claude-sonnet-5.6')

  const first = await kiroModel.doStream({
    prompt: [{ role: 'user', content: [{ type: 'text', text: 'Turn 1' }] }],
    headers: { [HEADER_SESSION_ID]: 'oc-recover-1', [HEADER_REQUEST_KIND]: 'primary', [HEADER_AGENT_ID]: 'build' },
  })
  await collectStream(first.stream)

  // Simulate idle eviction / close of the warm Kiro session.
  await rpc.closeSessions!({ provider: 'kiro' }, {})

  // Next turn on the same OpenCode thread recovers automatically without throwing "is not active".
  const second = await kiroModel.doStream({
    prompt: [
      { role: 'user', content: [{ type: 'text', text: 'Turn 1' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'Finished Turn 1' }] },
      { role: 'user', content: [{ type: 'text', text: 'continue please' }] },
    ],
    headers: { [HEADER_SESSION_ID]: 'oc-recover-1', [HEADER_REQUEST_KIND]: 'primary', [HEADER_AGENT_ID]: 'build' },
  })
  const parts = await collectStream(second.stream)
  const text = parts
    .filter((p): p is Extract<LanguageModelV3StreamPart, { type: 'text-delta' }> => p.type === 'text-delta')
    .map((p) => p.delta)
    .join('')
  assert.match(text, /Finished Turn 1/)
  assert.match(text, /continue please/)
})
