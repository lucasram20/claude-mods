import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { createAgentBridge } from '../core/bridge.ts'
import { createCodexProvider } from '../core/providers/codex.ts'
import type { PermissionPrompt, PlanEntry } from '../core/types.ts'
import {
  buildCodexShimModelEntries,
  CODEX_TOML_MANAGED_BEGIN,
  hasManagedCodexMcpConfig,
  hasManagedCodexShimModels,
  mergeCodexShimModels,
  patchCodexMcpConfig,
  removeCodexShimModels,
  unpatchCodexMcpConfig,
} from '../codex/models.ts'
import { startCodexAcpBridgeServer } from '../codex/server.ts'

const FAKE_CODEX = [process.execPath, join(import.meta.dirname, 'fixtures', 'fake-codex.mjs')] as const
const FAKE_AGY = [process.execPath, join(import.meta.dirname, 'fixtures', 'fake-agy.mjs')] as const
const FAKE_KIRO = [process.execPath, join(import.meta.dirname, 'fixtures', 'fake-kiro.mjs')] as const
const FAKE_CLAUDE = [process.execPath, join(import.meta.dirname, 'fixtures', 'fake-claude.mjs')] as const

function setupCodex(context: TestContext, extraEnv: NodeJS.ProcessEnv = {}) {
  const root = mkdtempSync(join(tmpdir(), 'agent-bridge-codex-core-'))
  const stateDir = join(root, 'state')
  const workspaceDir = join(root, 'workspace')
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(workspaceDir, { recursive: true })
  const logFile = join(root, 'codex.jsonl')

  const provider = createCodexProvider({
    command: FAKE_CODEX,
    env: { ...process.env, ...extraEnv, FAKE_CODEX_STATE_DIR: stateDir, FAKE_CODEX_LOG: logFile },
    clientInfo: { name: 'claude-mods-agent-bridge', version: '0.3.4-test' },
    waits: { probe: 5_000, reply: 5_000, loginStart: 5_000, loginFinish: 5_000, prompt: 10_000, idle: 60_000 },
  })

  context.after(async () => {
    await provider.closeAll()
    rmSync(root, { recursive: true, force: true })
  })

  return { root, provider, workspaceDir, logFile }
}

test('Codex provider supports local codex-shim/larp configs (requiresOpenaiAuth: false) and paginated catalog enrichment', async (context) => {
  const root = mkdtempSync(join(tmpdir(), 'agent-bridge-codex-shim-'))
  const catalogFile = join(root, 'custom_model_catalog.json')
  writeFileSync(
    catalogFile,
    JSON.stringify({
      models: [
        { slug: 'larp-daybreak-red', context_window: 1_000_000 },
        { slug: 'gpt-6-luna', context_window: 400_000 },
      ],
    }),
    'utf8',
  )
  context.after(() => rmSync(root, { recursive: true, force: true }))

  const { provider } = setupCodex(context, {
    FAKE_CODEX_LOCAL_SHIM: '1',
    FAKE_CODEX_ACTIVE_MODEL: 'larp-daybreak-red',
    FAKE_CODEX_MODEL_PROVIDER: 'codex_shim',
    FAKE_CODEX_CATALOG_JSON: catalogFile,
  })

  const status = await provider.status()
  assert.equal(status.installed, true)
  assert.equal(status.version, '0.174.0')
  assert.equal(status.signedIn, true)
  assert.equal(status.account, 'codex_shim (local config)')
  assert.equal(status.defaultModel, 'larp-daybreak-red')
  assert.deepEqual(
    status.models?.map((m) => m.id),
    ['larp-daybreak-red', 'gpt-6-luna', 'gpt-5.3-codex-spark'],
  )
  const larp = status.models?.find((m) => m.id === 'larp-daybreak-red')
  assert.equal(larp?.contextWindow, 1_000_000)
  assert.deepEqual(larp?.effortLevels, ['low', 'medium', 'high', 'xhigh'])
  assert.deepEqual(larp?.input, ['text', 'image'])
  const luna = status.models?.find((m) => m.id === 'gpt-6-luna')
  assert.equal(luna?.contextWindow, 400_000)
  assert.deepEqual(luna?.effortLevels, ['low', 'medium', 'high', 'xhigh', 'ultra'])
  const spark = status.models?.find((m) => m.id === 'gpt-5.3-codex-spark')
  assert.deepEqual(spark?.input, ['text'])
})

test('Codex provider runs login/logout, warm multi-turn streaming, images, approvals, user questions, and interrupts', async (context) => {
  const { provider, workspaceDir } = setupCodex(context)

  const before = await provider.status()
  assert.equal(before.signedIn, false)

  const flow = await provider.loginStart({ deviceAuth: true })
  assert.equal(flow.url, 'https://auth.openai.com/device')
  assert.equal(flow.userCode, 'CODEX-1234')
  assert.equal((await flow.wait).ok, true)

  const signedIn = await provider.status()
  assert.equal(signedIn.signedIn, true)
  assert.equal(signedIn.account, 'codex-user@example.com (pro)')

  // Host permission mode (non-delegated) maps to approvalPolicy=never & dangerFullAccess.
  const plans: PlanEntry[] = []
  const first = await provider.runTurn({
    prompt: 'Inspect repo',
    images: [{ data: 'aGVsbG8=', mimeType: 'image/png' }],
    cwd: workspaceDir,
    model: 'gpt-6-luna',
    effort: 'ultra',
    permissionMode: 'host',
    onEvent: (event) => {
      if (event.type === 'plan') plans.push(...event.entries)
    },
  })
  assert.equal(first.provider, 'codex')
  assert.equal(first.stopReason, 'end_turn')
  assert.match(first.text, /model=gpt-6-luna,effort=ultra,policy=never,sandbox=dangerFullAccess,perm=no-perm,imgs=1/)
  assert.equal(first.thoughts, 'Codex thinking on gpt-6-luna (ultra)')
  assert.equal(first.usage?.inputTokens, 210)
  assert.equal(first.usage?.thoughtTokens, 25)
  assert.equal(plans.length, 2)
  assert.ok(first.toolCalls.some((t) => t.name === 'shell' && t.output === 'On branch main'))
  assert.ok(first.toolCalls.some((t) => t.name === 'edit' && t.locations?.[0] === 'src/demo.ts'))

  // Delegated host mode forwards command approval to onPermission and remembers session grant.
  const prompts: PermissionPrompt[] = []
  const execTurn = await provider.runTurn({
    prompt: '__ASK_EXEC__',
    cwd: workspaceDir,
    sessionId: first.sessionId,
    permissionMode: 'host',
    delegateHostPermissions: true,
    onPermission: async (prompt) => {
      prompts.push(prompt)
      return { outcome: 'selected', optionId: 'accept', rememberForSession: true }
    },
  })
  assert.equal(prompts.length, 1)
  assert.equal(prompts[0]?.command, 'npm test')
  assert.match(execTurn.text, /policy=on-request,sandbox=dangerFullAccess,perm=acceptForSession/)

  // User questions always surface to onPermission even in full-access.
  const questionTurn = await provider.runTurn({
    prompt: '__ASK_QUESTION__',
    cwd: workspaceDir,
    sessionId: first.sessionId,
    permissionMode: 'full-access',
    onPermission: async (prompt) => {
      assert.equal(prompt.isUserQuestion, true)
      return { outcome: 'selected', optionId: 'YAML' }
    },
  })
  assert.match(questionTurn.text, /perm=YAML/)

  // AbortSignal sends turn/interrupt and returns stopReason='cancelled'.
  const controller = new AbortController()
  const cancelled = await provider.runTurn({
    prompt: '__SLOW__',
    cwd: workspaceDir,
    sessionId: first.sessionId,
    signal: controller.signal,
    onEvent: (event) => {
      if (event.type === 'tool_call' && event.title === 'sleep 30') controller.abort()
    },
  })
  assert.equal(cancelled.stopReason, 'cancelled')

  assert.equal((await provider.logout()).ok, true)
  assert.equal((await provider.status()).signedIn, false)
})

test('Codex loopback ACP bridge serves /health, /v1/models, /v1/responses (SSE + JSON + warm sessions), and /v1/chat/completions', async (context) => {
  const root = mkdtempSync(join(tmpdir(), 'agent-bridge-codex-http-'))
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

  // Sign in fake agy & fake kiro.
  await bridge.antigravity.loginStart()
  assert.equal((await bridge.antigravity.loginSubmit('fake-auth-code')).ok, true)
  const kiroLogin = await bridge.kiro.loginStart()
  assert.equal((await kiroLogin.wait).ok, true)

  const running = await startCodexAcpBridgeServer(bridge, {
    port: 0,
    defaultCwd: workspaceDir,
    permissionMode: 'host',
  })
  context.after(async () => {
    await running.close()
    rmSync(root, { recursive: true, force: true })
  })

  // /health
  const healthRes = await fetch(`http://${running.host}:${running.port}/health`)
  assert.equal(healthRes.status, 200)
  const health = (await healthRes.json()) as { ok: boolean; service: string }
  assert.equal(health.ok, true)
  assert.equal(health.service, 'agent-bridge-codex')

  // /v1/models lists both agy-acp/* and kiro-acp/* models.
  const modelsRes = await fetch(`${running.baseUrl}/models`)
  assert.equal(modelsRes.status, 200)
  const modelsJson = (await modelsRes.json()) as { data: { id: string }[] }
  assert.ok(modelsJson.data.some((m) => m.id === 'agy-acp/gemini-helium'))
  assert.ok(modelsJson.data.some((m) => m.id === 'kiro-acp/claude-sonnet-5.6'))

  // /v1/responses streaming SSE against Kiro ACP in host mode (autopilot=on, reasoning effort, image, <cwd>).
  const sseRes = await fetch(`${running.baseUrl}/responses`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'kiro-acp/claude-sonnet-5.6',
      stream: true,
      prompt_cache_key: 'codex-thread-abc',
      reasoning: { effort: 'xhigh' },
      input: [
        {
          role: 'user',
          content: [{ type: 'input_text', text: `<environment_context><cwd>${workspaceDir}</cwd></environment_context>` }],
        },
        {
          role: 'user',
          content: [
            { type: 'input_text', text: 'Summarize changes' },
            { type: 'input_image', image_url: 'data:image/png;base64,aGVsbG8=' },
          ],
        },
      ],
    }),
  })
  assert.equal(sseRes.status, 200)
  const sseText = await sseRes.text()
  assert.match(sseText, /event: response\.created/)
  assert.match(sseText, /event: response\.reasoning_summary_text\.delta/)
  assert.match(sseText, /event: response\.output_text\.delta/)
  assert.match(sseText, /event: response\.completed/)
  assert.match(sseText, /model=claude-sonnet-5\.6,effort=xhigh,autopilot=on/)

  // Follow-up request with same prompt_cache_key reuses the warm Kiro ACP session.
  const nonStreamRes = await fetch(`${running.baseUrl}/responses`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'kiro-acp/claude-sonnet-5.6',
      stream: false,
      prompt_cache_key: 'codex-thread-abc',
      input: 'Follow up turn',
    }),
  })
  assert.equal(nonStreamRes.status, 200)
  const nonStreamJson = (await nonStreamRes.json()) as { output_text: string }
  assert.match(nonStreamJson.output_text, /Follow up turn/)
  assert.equal(bridge.kiro.listSessions().length, 1)
  assert.equal(bridge.kiro.listSessions()[0]?.turns, 2)

  // /v1/chat/completions against Antigravity ACP (used by codex-shim /responses/compact).
  const chatRes = await fetch(`${running.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'agy-acp/gemini-4-carbon',
      stream: false,
      reasoning_effort: 'high',
      messages: [{ role: 'user', content: 'Compact this thread' }],
    }),
  })
  assert.equal(chatRes.status, 200)
  const chatJson = (await chatRes.json()) as { choices: { message: { content: string } }[] }
  assert.match(chatJson.choices[0]?.message.content ?? '', /agy\[gemini-4-carbon\/high\/no-perm\]: Compact this thread/)
})

test('codex-shim models.json merge and ~/.codex/config.toml MCP patch preserve existing larp/codex_shim entries and uninstall cleanly', (context) => {
  const root = mkdtempSync(join(tmpdir(), 'agent-bridge-codex-cfg-'))
  context.after(() => rmSync(root, { recursive: true, force: true }))

  const modelsJsonPath = join(root, '.codex-shim', 'models.json')
  const codexConfigPath = join(root, '.codex', 'config.toml')
  mkdirSync(join(root, '.codex-shim'), { recursive: true })
  mkdirSync(join(root, '.codex'), { recursive: true })

  writeFileSync(
    modelsJsonPath,
    JSON.stringify({
      models: [
        {
          slug: 'larp-custom-openai-daybreak-red',
          model: 'larp/daybreak-red',
          display_name: 'Larp Daybreak Red',
          provider: 'openai-responses',
          base_url: 'http://127.0.0.1:47899/v1',
          api_key: 'larp-secret',
          max_context_limit: 1_000_000,
        },
        {
          slug: 'omni-kiro-gpt-5-6-luna',
          model: 'kr/gpt-5.6-luna',
          display_name: 'Kiro — GPT-5.6 Luna',
          provider: 'generic-chat-completion-api',
          base_url: 'http://127.0.0.1:20128/v1',
          api_key: 'omni-key',
          max_context_limit: 400_000,
        },
        {
          slug: 'omni-grok-4-6',
          model: 'gc/grok-4.6',
          display_name: 'Grok — 4.6',
          provider: 'generic-chat-completion-api',
          base_url: 'http://127.0.0.1:20128/v1',
          api_key: 'omni-key',
          max_context_limit: 500_000,
        },
      ],
    }),
    'utf8',
  )

  const originalToml = [
    '# >>> codex-shim managed >>>',
    'model = "larp-custom-openai-daybreak-red"',
    'model_provider = "codex_shim"',
    'model_catalog_json = "C:/Users/demo/codex-shim/.codex-shim/custom_model_catalog.json"',
    '',
    '[model_providers.codex_shim]',
    'base_url = "http://127.0.0.1:8765/v1"',
    '# <<< codex-shim managed <<<',
    '',
    '[model_providers.larp]',
    'base_url = "http://127.0.0.1:47899/v1"',
    '',
  ].join('\n')
  writeFileSync(codexConfigPath, originalToml, 'utf8')

  const entries = buildCodexShimModelEntries({
    antigravityModels: [
      { id: 'gemini-helium', name: 'Gemini Helium', contextWindow: 1_048_576, maxOutputTokens: 65_536, input: ['text', 'image'] },
    ],
    kiroModels: [
      { id: 'auto', name: 'auto', contextWindow: 1_000_000, input: ['text'] },
      { id: 'claude-sonnet-5.6', name: 'claude-sonnet-5.6', contextWindow: 1_000_000, input: ['text', 'image'] },
    ],
  })
  assert.equal(entries.length, 3)
  assert.equal(entries[0]?.slug, 'agy-acp-gemini-helium')
  assert.equal(entries[0]?.display_name, 'Antigravity ACP — Gemini Helium')
  assert.equal(entries[0]?.index, 900)
  assert.equal(entries[0]?.no_image_support, false)
  // Flagship claude-sonnet-5.6 sorts ahead of `auto` with clean display names and descending index.
  assert.equal(entries[1]?.slug, 'kiro-acp-claude-sonnet-5-6')
  assert.equal(entries[1]?.display_name, 'Kiro ACP — Claude Sonnet 5.6')
  assert.equal(entries[1]?.index, 899)
  assert.equal(entries[2]?.slug, 'kiro-acp-auto')
  assert.equal(entries[2]?.display_name, 'Kiro ACP — Auto')
  assert.equal(entries[2]?.index, 898)
  assert.equal(entries[2]?.no_image_support, true)

  const merged = mergeCodexShimModels(modelsJsonPath, entries, { replaceLegacyOmniKiro: true })
  assert.equal(merged.addedCount, 3)
  assert.equal(merged.preservedCount, 2)
  assert.equal(merged.removedLegacyCount, 1)
  assert.equal(hasManagedCodexShimModels(modelsJsonPath), true)

  // Re-merging is idempotent (no duplicate agy-acp-* / kiro-acp-* entries) and preserves larp + non-Kiro omni models.
  const mergedAgain = mergeCodexShimModels(modelsJsonPath, entries, { replaceLegacyOmniKiro: true })
  assert.equal(mergedAgain.preservedCount, 2)
  assert.equal(mergedAgain.removedLegacyCount, 0)
  const modelsAfter = JSON.parse(readFileSync(modelsJsonPath, 'utf8')) as { models: { slug: string }[] }
  assert.deepEqual(
    modelsAfter.models.map((m) => m.slug),
    [
      'larp-custom-openai-daybreak-red',
      'omni-grok-4-6',
      'agy-acp-gemini-helium',
      'kiro-acp-claude-sonnet-5-6',
      'kiro-acp-auto',
    ],
  )

  // Patching config.toml preserves codex-shim & larp sections untouched.
  patchCodexMcpConfig(codexConfigPath, join(root, 'runtime', 'claude', 'main.ts'))
  assert.equal(hasManagedCodexMcpConfig(codexConfigPath), true)
  const patchedToml = readFileSync(codexConfigPath, 'utf8')
  assert.match(patchedToml, /model = "larp-custom-openai-daybreak-red"/)
  assert.match(patchedToml, /\[model_providers\.codex_shim\]/)
  assert.match(patchedToml, /\[model_providers\.larp\]/)
  assert.match(patchedToml, new RegExp(CODEX_TOML_MANAGED_BEGIN))
  assert.match(patchedToml, /\[mcp_servers\.agent-bridge\]/)
  assert.match(patchedToml, /--ensure-codex-bridge/)

  // Unpatching removes ONLY agent-bridge entries and keeps larp/codex-shim intact.
  const removedModels = removeCodexShimModels(modelsJsonPath)
  assert.equal(removedModels.removedCount, 3)
  assert.equal(hasManagedCodexShimModels(modelsJsonPath), false)
  const remainingModels = JSON.parse(readFileSync(modelsJsonPath, 'utf8')) as { models: { slug: string }[] }
  assert.deepEqual(
    remainingModels.models.map((m) => m.slug),
    ['larp-custom-openai-daybreak-red', 'omni-grok-4-6'],
  )

  const unpatched = unpatchCodexMcpConfig(codexConfigPath)
  assert.equal(unpatched.removed, true)
  assert.equal(hasManagedCodexMcpConfig(codexConfigPath), false)
  const finalToml = readFileSync(codexConfigPath, 'utf8')
  assert.match(finalToml, /model = "larp-custom-openai-daybreak-red"/)
  assert.match(finalToml, /\[model_providers\.larp\]/)
  assert.equal(finalToml.includes('[mcp_servers.agent-bridge]'), false)
})
