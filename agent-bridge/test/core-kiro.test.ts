import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { createKiroProvider, kiroAutopilotForMode, parseKiroModelList, parseKiroModelMeta } from '../core/providers/kiro.ts'
import type { PermissionPrompt } from '../core/types.ts'

const FAKE_KIRO = [process.execPath, join(import.meta.dirname, 'fixtures', 'fake-kiro.mjs')] as const

function setupKiro(context: TestContext, extraEnv: NodeJS.ProcessEnv = {}) {
  const root = mkdtempSync(join(tmpdir(), 'agent-bridge-kiro-core-'))
  const stateDir = join(root, 'state')
  const workspaceDir = join(root, 'workspace')
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(workspaceDir, { recursive: true })
  const logFile = join(root, 'kiro.jsonl')

  const provider = createKiroProvider({
    command: FAKE_KIRO,
    env: { ...process.env, ...extraEnv, FAKE_KIRO_STATE_DIR: stateDir, FAKE_KIRO_LOG: logFile },
    clientInfo: { name: 'claude-mods-agent-bridge', version: '0.2.0-test' },
    waits: { probe: 5_000, reply: 5_000, loginStart: 5_000, loginFinish: 5_000, prompt: 10_000, idle: 60_000 },
  })

  context.after(async () => {
    await provider.closeAll()
    rmSync(root, { recursive: true, force: true })
  })

  const readLog = () =>
    readFileSync(logFile, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>)

  const signIn = async () => {
    const flow = await provider.loginStart()
    assert.equal(flow.url, 'https://view.awsapps.com/start/#/device')
    assert.equal(flow.userCode, 'ABCD-EFGH')
    const outcome = await flow.wait
    assert.equal(outcome.ok, true)
  }

  return { provider, workspaceDir, readLog, signIn }
}

test('does not call --list-models while signed out, then discovers models and agents once signed in', async (context) => {
  const { provider, readLog, signIn } = setupKiro(context)

  const before = await provider.status()
  assert.equal(before.installed, true)
  assert.equal(before.version, '3.10.1')
  assert.equal(before.signedIn, false)
  assert.equal(
    readLog().some((entry) => entry.event === 'unexpected_list_models_while_signed_out'),
    false,
  )

  await signIn()

  const after = await provider.status()
  assert.equal(after.signedIn, true)
  assert.equal(after.account, 'kiro-user@example.com')
  assert.equal(after.defaultModel, 'auto')
  assert.deepEqual(
    after.models?.map((m) => m.id),
    ['auto', 'claude-sonnet-5.6', 'claude-sonnet-5.5', 'claude-opus-5.5', 'claude-haiku-5.5'],
  )
  const sonnet56 = after.models?.find((m) => m.id === 'claude-sonnet-5.6')
  assert.deepEqual(sonnet56?.effortLevels, ['low', 'medium', 'high', 'xhigh', 'max'])
  assert.equal(sonnet56?.defaultEffort, 'medium')
  assert.equal(sonnet56?.contextWindow, 1_000_000)
  assert.deepEqual(sonnet56?.input, ['text', 'image'])
  const haiku = after.models?.find((m) => m.id === 'claude-haiku-5.5')
  assert.deepEqual(haiku?.effortLevels, ['low', 'medium', 'high', 'xhigh', 'max'])
  assert.equal(haiku?.contextWindow, 500_000)
  assert.deepEqual(
    after.agents?.map((a) => a.id),
    ['default', 'reviewer'],
  )
  assert.equal(after.defaultAgent, 'default')

  const out = await provider.logout()
  assert.equal(out.ok, true)
  const signedOut = await provider.status()
  assert.equal(signedOut.signedIn, false)
})

test('launches Kiro ACP v3 matching T3 Code and applies agent -> model -> effort -> autopilot in order', async (context) => {
  const { provider, workspaceDir, readLog, signIn } = setupKiro(context)
  await signIn()

  const result = await provider.runTurn({
    prompt: 'Review auth module',
    cwd: workspaceDir,
    agent: 'reviewer',
    model: 'claude-sonnet-5.5',
    effort: 'xhigh',
    permissionMode: 'supervised',
  })

  assert.equal(
    result.text,
    'kiro[agent=reviewer,model=claude-sonnet-5.5,effort=xhigh,autopilot=off,perm=no-perm]: Review auth module',
  )
  assert.equal(result.agent, 'reviewer')
  assert.equal(result.model, 'claude-sonnet-5.5')
  assert.equal(result.effort, 'xhigh')
  assert.equal(result.thoughts, 'Kiro thinking on claude-sonnet-5.5 (xhigh)')
  assert.equal(result.toolCalls[0]?.output, 'Scanned 3 files')

  const entries = readLog()
  const acpSpawn = entries.find((e) => e.event === 'spawn' && Array.isArray(e.args) && e.args.includes('acp'))
  assert.deepEqual((acpSpawn?.args as string[] | undefined)?.slice(-3), ['acp', '--agent-engine=v3', '--auth-method=cli'])

  const initEvent = entries.find((e) => e.event === 'initialize')
  const meta = ((initEvent?.params as { clientCapabilities?: { _meta?: unknown } } | undefined)?.clientCapabilities?._meta) as
    | { kiro?: { hooks?: { enabled?: boolean; v2?: boolean } } }
    | undefined
  assert.deepEqual(meta, { kiro: { hooks: { enabled: true, v2: true } } })

  const configWrites = entries
    .filter((e) => e.event === 'set_config_option')
    .map((e) => `${String(e.configId)}=${String(e.value)}`)
  assert.deepEqual(configWrites, [
    'mode=reviewer',
    'model=claude-sonnet-5.5',
    'effortLevel=xhigh',
    'autopilot=off',
  ])

  // Switching to full-access updates autopilot to "on" on the warm session and forwards ACP image blocks.
  const second = await provider.runTurn({
    prompt: 'Apply fix',
    images: [{ data: 'aGVsbG8=', mimeType: 'image/png' }],
    cwd: workspaceDir,
    sessionId: result.sessionId,
    permissionMode: 'full-access',
  })
  assert.match(second.text, /autopilot=on/)
  const promptBlocks = readLog()
    .filter((e) => e.event === 'prompt')
    .at(-1)?.blocks as { type: string; data?: string; mimeType?: string }[] | undefined
  assert.deepEqual(promptBlocks?.[1], { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' })
})

test('never auto-grants Kiro persistent allow_always and surfaces turn_approval file reviews', async (context) => {
  const { provider, workspaceDir, signIn } = setupKiro(context)
  await signIn()

  // Even in full-access mode, if Kiro offers ONLY allow_always (no allow_once), it must ask the user.
  const asked: PermissionPrompt[] = []
  const persistent = await provider.runTurn({
    prompt: '__ALLOW_ALWAYS_ONLY__',
    cwd: workspaceDir,
    permissionMode: 'full-access',
    onPermission: async (prompt) => {
      asked.push(prompt)
      return { outcome: 'selected', optionId: 'reject_once' }
    },
  })
  assert.equal(asked.length, 1)
  assert.match(persistent.text, /perm=reject_once/)

  // Supervised turn review surfaces `_meta.kiro.files` cleanly to the user.
  const reviews: PermissionPrompt[] = []
  const reviewed = await provider.runTurn({
    prompt: '__TURN_REVIEW__',
    cwd: workspaceDir,
    permissionMode: 'supervised',
    onPermission: async (prompt) => {
      reviews.push(prompt)
      return { outcome: 'selected', optionId: 'accept_changes' }
    },
  })
  assert.equal(reviews.length, 1)
  assert.equal(reviews[0]?.isTurnReview, true)
  assert.deepEqual(reviews[0]?.files, ['src/a.ts', 'src/b.ts', 'c:/Users/demo/c.ts'])
  assert.match(reviewed.text, /perm=accept_changes/)

  // Host permission mode sets Kiro autopilot=on and never hangs on turn_approval.
  assert.equal(kiroAutopilotForMode('host'), 'on')
  assert.equal(kiroAutopilotForMode('full-access'), 'on')
  assert.equal(kiroAutopilotForMode('supervised'), 'off')
  const hostReviewed = await provider.runTurn({
    prompt: '__TURN_REVIEW__',
    cwd: workspaceDir,
    permissionMode: 'host',
    onPermission: async () => {
      throw new Error('Non-delegated host mode should auto-approve without hanging')
    },
  })
  assert.match(hostReviewed.text, /autopilot=on,perm=accept_changes/)
})

test('drops Kiro internal ContextualHookInvoked noise and deduplicates non-zero shell exit output', async (context) => {
  const { provider, workspaceDir, signIn } = setupKiro(context)
  await signIn()

  const result = await provider.runTurn({
    prompt: '__HOOK_AND_EXIT__',
    cwd: workspaceDir,
    permissionMode: 'host',
  })
  assert.equal(result.toolCalls.some((t) => t.id === 'hook-1'), false)
  const failedShell = result.toolCalls.find((t) => t.id === 'shell-fail-1')
  assert.ok(failedShell)
  const occurrences = (failedShell.output ?? '').split('Cannot find module missing.js').length - 1
  assert.equal(occurrences, 1, `Expected deduplicated shell output, got: ${failedShell.output}`)
})

test('drops Kiro fetch_cloud_config tool calls, handles plan_update, and decodes file:// diff URIs', async (context) => {
  const { provider, workspaceDir, signIn } = setupKiro(context)
  await signIn()

  const plans: string[] = []
  const result = await provider.runTurn({
    prompt: '__CLOUD_AND_DIFF__',
    cwd: workspaceDir,
    onEvent: (event) => {
      if (event.type === 'plan') plans.push(...event.entries.map((e) => e.content))
    },
  })
  assert.equal(result.toolCalls.some((t) => t.id === 'cloud-1'), false)
  assert.deepEqual(plans, ['Check logs'])
  const diffCall = result.toolCalls.find((t) => t.id === 'diff-1')
  assert.equal(diffCall?.diffs?.[0]?.path, 'c:/Users/demo/fetch-opgg.ts')
  assert.match(diffCall?.output ?? '', /\[diff: c:\/Users\/demo\/fetch-opgg\.ts\]/)
})

test('cancels an active Kiro prompt via AbortSignal', async (context) => {
  const { provider, workspaceDir, signIn } = setupKiro(context)
  await signIn()

  const controller = new AbortController()
  const result = await provider.runTurn({
    prompt: '__SLOW__',
    cwd: workspaceDir,
    signal: controller.signal,
    onEvent: (event) => {
      if (event.type === 'tool_call' && event.title === 'Long task') controller.abort()
    },
  })
  assert.equal(result.stopReason, 'cancelled')
})

test('drainAll lets an active Kiro turn finish cleanly, resets stall timeout on activity, and answers -32601 on unsupported extensions', async (context) => {
  const root = mkdtempSync(join(tmpdir(), 'agent-bridge-kiro-drain-'))
  const stateDir = join(root, 'state')
  const workspaceDir = join(root, 'workspace')
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(workspaceDir, { recursive: true })

  // Intentionally short 320ms stall window: __ACTIVE_STREAM__ runs ~560ms with chunks every 140ms.
  const provider = createKiroProvider({
    command: FAKE_KIRO,
    env: { ...process.env, FAKE_KIRO_STATE_DIR: stateDir },
    waits: { probe: 5_000, reply: 5_000, loginStart: 5_000, loginFinish: 5_000, prompt: 320, idle: 60_000 },
  })
  context.after(async () => {
    await provider.closeAll()
    rmSync(root, { recursive: true, force: true })
  })

  const flow = await provider.loginStart()
  assert.equal((await flow.wait).ok, true)

  let drainedMidTurn = false
  const result = await provider.runTurn({
    prompt: '__ACTIVE_STREAM__',
    cwd: workspaceDir,
    permissionMode: 'host',
    onEvent: (event) => {
      if (event.type === 'thought' && !drainedMidTurn) {
        drainedMidTurn = true
        void provider.drainAll()
      }
    },
  })
  assert.equal(drainedMidTurn, true)
  assert.equal(result.stopReason, 'end_turn')
  assert.equal(result.text, 'stream-ok[ext=-32601]')
  // Session auto-closes right after the active turn completes.
  await new Promise((resolve) => setTimeout(resolve, 60))
  assert.equal(provider.listSessions().length, 0)
})

test('prefers live _meta.kiro effort metadata and marks vision-capable Claude, GPT-5.6, Grok 4.7 and Kimi K3 models', () => {
  const sessionResult = {
    configOptions: [
      {
        id: 'model',
        type: 'select',
        options: [
          {
            value: 'claude-opus-4.7',
            _meta: { kiro: { hasEffort: true, effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffortLevel: 'xhigh' } },
          },
          {
            value: 'claude-opus-4.6',
            _meta: { kiro: { hasEffort: true, effortLevels: ['low', 'medium', 'high', 'max'], defaultEffortLevel: 'high' } },
          },
          { value: 'deepseek-3.2', _meta: { kiro: { hasEffort: false } } },
        ],
      },
    ],
  }
  const meta = parseKiroModelMeta(sessionResult)
  const { models } = parseKiroModelList(
    JSON.stringify({
      default_model: 'auto',
      models: [
        { model_id: 'claude-opus-4.7', context_window_tokens: 1_000_000 },
        { model_id: 'claude-opus-4.6', context_window_tokens: 1_000_000 },
        { model_id: 'claude-haiku-4.5', context_window_tokens: 200_000 },
        { model_id: 'gpt-5.6-sol', context_window_tokens: 986_000 },
        { model_id: 'grok-4.7', context_window_tokens: 500_000 },
        { model_id: 'kimi-k3', context_window_tokens: 1_000_000 },
        { model_id: 'amazon-ergo', context_window_tokens: 1_000_000 },
        { model_id: 'deepseek-3.2', context_window_tokens: 164_000 },
      ],
    }),
    meta,
  )
  const opus47 = models.find((m) => m.id === 'claude-opus-4.7')
  assert.equal(opus47?.defaultEffort, 'xhigh')
  assert.deepEqual(opus47?.input, ['text', 'image'])
  const opus46 = models.find((m) => m.id === 'claude-opus-4.6')
  assert.deepEqual(opus46?.effortLevels, ['low', 'medium', 'high', 'max'])
  assert.deepEqual(opus46?.input, ['text', 'image'])
  for (const id of ['claude-haiku-4.5', 'gpt-5.6-sol', 'grok-4.7', 'kimi-k3']) {
    assert.deepEqual(models.find((m) => m.id === id)?.input, ['text', 'image'], `${id} should report vision`)
  }
  assert.equal(models.find((m) => m.id === 'amazon-ergo')?.input, undefined)
  assert.equal(models.find((m) => m.id === 'deepseek-3.2')?.effortLevels, undefined)
  assert.equal(models.find((m) => m.id === 'deepseek-3.2')?.input, undefined)
})
