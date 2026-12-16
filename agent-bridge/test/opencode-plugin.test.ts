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
  createOpenCodePlugin,
  KIRO_PROVIDER_ID,
  KIRO_SDK_PACKAGE,
} from '../opencode/index.ts'
import { HEADER_REQUEST_KIND, HEADER_SESSION_ID } from '../opencode/language-model.ts'
import { createOpenCodeTuiPlugin } from '../opencode/tui.ts'

const FAKE_AGY = [process.execPath, join(import.meta.dirname, 'fixtures', 'fake-agy.mjs')] as const
const FAKE_KIRO = [process.execPath, join(import.meta.dirname, 'fixtures', 'fake-kiro.mjs')] as const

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
  const workspaceDir = join(root, 'workspace')
  mkdirSync(kiroStateDir, { recursive: true })
  mkdirSync(workspaceDir, { recursive: true })

  const storageMap = new Map<string, unknown>()
  let providerTransform: ((editor: { add: (entry: { info: { id: string; name: string }; models: { id: string }[] }) => void }) => void) | undefined
  let providers: { info: { id: string; name: string }; models: { id: string }[] }[] = []
  const sdkHooks: ((event: { package: string; sdk?: { languageModel: (id: string) => LanguageModelV3 } }) => void)[] = []
  let rpcHandlers: Record<string, (input: unknown, ctx: unknown) => Promise<unknown>> = {}
  const assertedPermissions: Record<string, unknown>[] = []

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
        create: async () => ({ id: 'form-1' }),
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
  }
}

test('OpenCode registers agy-acp and kiro-acp as first-class model providers and streams ACP turns natively', async (context) => {
  const { getProviders, getRpc, getLanguageModel, assertedPermissions } = await setupOpenCode(context)
  const rpc = getRpc()

  // Sign in to isolated Antigravity profile via RPC (triggers provider reload).
  const agyStart = (await rpc.agyLoginStart!({}, {})) as { ok: boolean; url: string }
  assert.equal(agyStart.ok, true)
  assert.match(agyStart.url, /accounts\.google\.com/)
  const agyDone = (await rpc.agyLoginSubmit!({ code: 'fake-auth-code' }, {})) as { ok: boolean; modelsCount: number }
  assert.equal(agyDone.ok, true)
  assert.equal(agyDone.modelsCount, 3)

  // Sign in to Kiro via RPC (triggers provider reload).
  const kiroStart = (await rpc.kiroLoginStart!({}, {})) as { ok: boolean; userCode: string }
  assert.equal(kiroStart.ok, true)
  assert.equal(kiroStart.userCode, 'ABCD-EFGH')
  const kiroDone = (await rpc.kiroLoginWait!({}, {})) as { ok: boolean; modelsCount: number }
  assert.equal(kiroDone.ok, true)
  assert.equal(kiroDone.modelsCount, 4)

  assert.deepEqual(
    getProviders()
      .map((p) => p.info.id)
      .sort(),
    [AGY_PROVIDER_ID, KIRO_PROVIDER_ID],
  )
  const kiroEntry = getProviders().find((p) => p.info.id === KIRO_PROVIDER_ID) as
    | { models: { id: string; variants?: { id: string }[]; limit?: { context: number } }[] }
    | undefined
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
  assert.match(agyText, /agy\[gemini-4-carbon\/xhigh\/allow_once\]: __ASK_EXEC__/)
  assert.equal(agyReasoning, 'Thinking on gemini-4-carbon')
  assert.equal(agyToolCalls.length, 1)
  assert.equal(agyToolCalls[0]?.providerExecuted, true)
  assert.equal(agyToolResults.length, 1)
  assert.deepEqual(agyToolResults[0]?.result, { type: 'text', value: 'README lines: 42' })
  assert.equal(agyFinish?.usage.inputTokens.total, 120)
  assert.equal(agyFinish?.usage.outputTokens.reasoning, 15)

  // Stream a primary Kiro ACP v3 turn with selected agent & effort.
  await rpc.setKiroAgent!({ agent: 'reviewer' }, {})
  const kiroModel = getLanguageModel(KIRO_SDK_PACKAGE, 'claude-sonnet-5.5')
  const kiroRes = await kiroModel.doStream({
    prompt: [{ role: 'user', content: [{ type: 'text', text: 'Check diff' }] }],
    headers: { [HEADER_SESSION_ID]: 'oc-thread-1', [HEADER_REQUEST_KIND]: 'primary' },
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
  assert.match(kiroText, /agent=reviewer,model=claude-sonnet-5\.5,effort=max,autopilot=off/)
  assert.equal(kiroReasoning, 'Kiro thinking on claude-sonnet-5.5 (max)')
  assert.deepEqual(kiroToolResults[0]?.result, { type: 'text', value: 'Scanned 3 files' })

  // Disconnecting both accounts removes them from OpenCode's registered providers.
  const agyOut = (await rpc.agyLogout!({}, {})) as { ok: boolean }
  assert.equal(agyOut.ok, true)
  assert.deepEqual(
    getProviders().map((p) => p.info.id),
    [KIRO_PROVIDER_ID],
  )
  const kiroOut = (await rpc.kiroLogout!({}, {})) as { ok: boolean }
  assert.equal(kiroOut.ok, true)
  assert.deepEqual(getProviders(), [])
})

test('OpenCode TUI plugin runs native dialog.prompt for /agy-login and /kiro-login over RPC', async (context) => {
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
    'kiro-login',
    'kiro-logout',
  ])

  // Trigger /agy-login in TUI -> opens native dialog.prompt with URL and submits pasted code.
  registeredCommands.get('agy-login')!()
  for (let i = 0; i < 40 && !toasts.some((t) => /3 models added/.test(t.message)); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  assert.equal(promptCalls.length, 1)
  assert.match(promptCalls[0]?.description ?? '', /Paste the authorization code/i)
  assert.ok((promptCalls[0]?.description?.length ?? 0) < 200, 'dialog description stays compact so the input field is never pushed off-screen')
  assert.ok(toasts.some((t) => t.variant === 'success' && /3 models added/.test(t.message)))

  // Trigger /kiro-login in TUI -> runs device flow and loads kiro-acp models.
  registeredCommands.get('kiro-login')!()
  for (let i = 0; i < 40 && !toasts.some((t) => /kiro-acp/.test(t.message)); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  assert.ok(toasts.some((t) => t.variant === 'success' && /kiro-acp/.test(t.message)))

  // Trigger /agy-logout and /kiro-logout in TUI -> confirms and disconnects both accounts.
  registeredCommands.get('agy-logout')!()
  for (let i = 0; i < 40 && !toasts.some((t) => /Antigravity Disconnected/.test(t.title ?? '')); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  assert.ok(toasts.some((t) => t.title === 'Antigravity Disconnected'))

  registeredCommands.get('kiro-logout')!()
  for (let i = 0; i < 40 && !toasts.some((t) => /Kiro Disconnected/.test(t.title ?? '')); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  assert.ok(toasts.some((t) => t.title === 'Kiro Disconnected'))
})
