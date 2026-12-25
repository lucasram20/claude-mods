import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import {
  buildClaudeStreamArgs,
  createClaudeProvider,
  parseClaudeAuthStatus,
  parseClaudeInitializeModels,
} from '../core/providers/claude.ts'
import type { PermissionPrompt, TurnEvent } from '../core/types.ts'

const FAKE_CLAUDE = [process.execPath, join(import.meta.dirname, 'fixtures', 'fake-claude.mjs')] as const

function setupClaude(context: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'agent-bridge-claude-core-'))
  const stateDir = join(root, 'state')
  const workspaceDir = join(root, 'workspace')
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(workspaceDir, { recursive: true })
  const logFile = join(root, 'claude.jsonl')

  const provider = createClaudeProvider({
    command: FAKE_CLAUDE,
    env: { ...process.env, FAKE_CLAUDE_STATE_DIR: stateDir, FAKE_CLAUDE_LOG: logFile },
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
    assert.match(flow.url ?? '', /claude\.ai\/oauth\/authorize/)
    const outcome = await flow.wait
    assert.equal(outcome.ok, true)
  }

  return { provider, workspaceDir, readLog, signIn }
}

test('parses auth status and deduplicates default Opus model cleanly', () => {
  assert.deepEqual(parseClaudeAuthStatus({ code: 1, stdout: '{"loggedIn":false}', stderr: '' }), { signedIn: false })
  assert.deepEqual(
    parseClaudeAuthStatus({
      code: 0,
      stdout: '{"loggedIn":true,"authMethod":"oauth_token","apiProvider":"firstParty"}',
      stderr: '',
    }),
    { signedIn: true, account: 'oauth_token · firstParty' },
  )

  const parsed = parseClaudeInitializeModels([
    {
      value: 'default',
      resolvedModel: 'claude-opus-5-6',
      displayName: 'Default (recommended)',
      supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    },
    {
      value: 'opus',
      resolvedModel: 'claude-opus-5-6',
      displayName: 'Opus 5.6',
      supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    },
    {
      value: 'sonnet',
      resolvedModel: 'claude-sonnet-5-6',
      displayName: 'Sonnet 5.6',
      supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    },
  ])
  assert.deepEqual(
    parsed.models.map((m) => m.id),
    ['opus', 'sonnet'],
  )
  assert.equal(parsed.defaultModel, 'opus')
  assert.equal(parsed.models[0]?.isDefault, true)
  assert.equal(parsed.models[0]?.defaultEffort, 'high')
})

test('never passes --safe-mode so user local proxy and gateway settings stay active', () => {
  const args = buildClaudeStreamArgs({ model: 'sonnet', effort: 'xhigh', permissionMode: 'full-access' })
  assert.equal(args.includes('--safe-mode'), false)
  assert.ok(args.includes('--permission-prompt-tool'))
  assert.ok(args.includes('stdio'))
  assert.ok(args.includes('manual'))
  assert.ok(args.includes('--effort'))
  assert.ok(args.includes('xhigh'))
})

test('probes status, signs in, lists deduplicated models/efforts/agents, and logs out', async (context) => {
  const { provider, signIn } = setupClaude(context)

  const before = await provider.status()
  assert.equal(before.installed, true)
  assert.equal(before.version, '2.1.357')
  assert.equal(before.signedIn, false)

  await signIn()

  const after = await provider.status()
  assert.equal(after.signedIn, true)
  assert.equal(after.defaultModel, 'opus')
  assert.deepEqual(
    after.models?.map((m) => m.id),
    ['opus', 'sonnet', 'haiku', 'claude-haiku-4-5'],
  )
  const sonnet = after.models?.find((m) => m.id === 'sonnet')
  assert.deepEqual(sonnet?.effortLevels, ['low', 'medium', 'high', 'xhigh', 'max'])
  assert.deepEqual(sonnet?.input, ['text', 'image'])
  assert.deepEqual(
    after.agents?.map((a) => a.id),
    ['Explore'],
  )

  const out = await provider.logout()
  assert.equal(out.ok, true)
  const signedOut = await provider.status()
  assert.equal(signedOut.signedIn, false)
})

test('streams thinking, text, tool_use/tool_result, TodoWrite, and usage; updates model live and respawns on effort change', async (context) => {
  const { provider, workspaceDir, readLog, signIn } = setupClaude(context)
  await signIn()

  const events: TurnEvent[] = []
  const first = await provider.runTurn({
    prompt: 'Inspect README',
    cwd: workspaceDir,
    model: 'sonnet',
    effort: 'high',
    permissionMode: 'supervised',
    onEvent: (event) => events.push(event),
  })

  assert.equal(first.thoughts, 'Claude thinking on sonnet (high)')
  assert.match(first.text, /session=claude-sess-1,model=sonnet,effort=high,mode=manual,perm=no-perm/)
  assert.equal(first.toolCalls[0]?.name, 'Read')
  assert.equal(first.toolCalls[0]?.output, 'README lines: 99')
  assert.equal(first.usage?.inputTokens, 150)
  assert.equal(first.usage?.outputTokens, 60)
  assert.equal(first.usage?.cachedReadTokens, 30)
  assert.equal(first.usage?.cachedWriteTokens, 10)
  assert.equal(first.usage?.totalTokens, 250)
  assert.ok(events.some((e) => e.type === 'plan' && e.entries[0]?.content === 'Check docs'))

  // Changing model on the warm session sends live `set_model` (no respawn).
  const spawnsBefore = readLog().filter((e) => e.event === 'spawn' && Array.isArray(e.args) && e.args.includes('-p')).length
  const second = await provider.runTurn({
    prompt: 'Switch model',
    cwd: workspaceDir,
    sessionId: first.sessionId,
    model: 'opus',
    effort: 'high',
  })
  assert.match(second.text, /model=opus,effort=high/)
  const spawnsAfterModel = readLog().filter((e) => e.event === 'spawn' && Array.isArray(e.args) && e.args.includes('-p')).length
  assert.equal(spawnsAfterModel, spawnsBefore)
  assert.ok(readLog().some((e) => e.event === 'set_model' && e.model === 'opus'))

  // Changing effort must respawn with `--resume <nativeSessionId> --effort <level>` because v2 rejects `set_effort`.
  const third = await provider.runTurn({
    prompt: 'Raise effort',
    cwd: workspaceDir,
    sessionId: first.sessionId,
    model: 'opus',
    effort: 'max',
  })
  assert.match(third.text, /session=claude-sess-1,model=opus,effort=max/)
  const streamSpawns = readLog().filter((e) => e.event === 'spawn' && Array.isArray(e.args) && e.args.includes('-p'))
  assert.equal(streamSpawns.length, spawnsBefore + 1)
  const respawnArgs = streamSpawns.at(-1)?.args as string[]
  assert.ok(respawnArgs.includes('--resume'))
  assert.ok(respawnArgs.includes('claude-sess-1'))
  assert.ok(respawnArgs.includes('--effort'))
  assert.ok(respawnArgs.includes('max'))
})

test('enforces 4-mode permission policy and always prompts on AskUserQuestion even in full-access', async (context) => {
  const { provider, workspaceDir, signIn } = setupClaude(context)
  await signIn()

  // supervised: prompts on Bash
  const asked: PermissionPrompt[] = []
  const supervised = await provider.runTurn({
    prompt: '__ASK_EXEC__',
    cwd: workspaceDir,
    permissionMode: 'supervised',
    onPermission: async (prompt) => {
      asked.push(prompt)
      return { outcome: 'selected', optionId: 'allow_once' }
    },
  })
  assert.equal(asked.length, 1)
  assert.match(supervised.text, /perm=allow/)

  // auto-edits: auto-allows in-workspace Edit, prompts outside workspace
  let editPrompts = 0
  const inWorkspace = await provider.runTurn({
    prompt: '__ASK_EDIT__',
    cwd: workspaceDir,
    permissionMode: 'auto-edits',
    onPermission: async () => {
      editPrompts += 1
      return { outcome: 'selected', optionId: 'reject_once' }
    },
  })
  assert.equal(editPrompts, 0)
  assert.match(inWorkspace.text, /perm=allow/)

  const outside = await provider.runTurn({
    prompt: '__ASK_EDIT__ __OUTSIDE__',
    cwd: workspaceDir,
    permissionMode: 'auto-edits',
    onPermission: async () => {
      editPrompts += 1
      return { outcome: 'selected', optionId: 'reject_once' }
    },
  })
  assert.equal(editPrompts, 1)
  assert.match(outside.text, /perm=deny/)

  // full-access: auto-allows Bash, still prompts AskUserQuestion
  let fullPrompts = 0
  const bashFull = await provider.runTurn({
    prompt: '__ASK_EXEC__',
    cwd: workspaceDir,
    permissionMode: 'full-access',
    onPermission: async () => {
      fullPrompts += 1
      return { outcome: 'selected', optionId: 'allow_once' }
    },
  })
  assert.equal(fullPrompts, 0)
  assert.match(bashFull.text, /perm=allow/)

  const qFull = await provider.runTurn({
    prompt: '__ASK_QUESTION__',
    cwd: workspaceDir,
    permissionMode: 'full-access',
    onPermission: async (prompt) => {
      assert.equal(prompt.isUserQuestion, true)
      fullPrompts += 1
      return { outcome: 'selected', optionId: 'reject_once' }
    },
  })
  assert.equal(fullPrompts, 1)
  assert.match(qFull.text, /perm=deny/)

  // read-only: denies Bash without prompting
  const ro = await provider.runTurn({
    prompt: '__ASK_EXEC__',
    cwd: workspaceDir,
    permissionMode: 'read-only',
    onPermission: async () => {
      throw new Error('Should not prompt in read-only mode')
    },
  })
  assert.match(ro.text, /perm=deny/)
})

test('interrupts an active Claude Code turn via AbortSignal', async (context) => {
  const { provider, workspaceDir, signIn } = setupClaude(context)
  await signIn()

  const controller = new AbortController()
  const result = await provider.runTurn({
    prompt: '__SLOW__',
    cwd: workspaceDir,
    signal: controller.signal,
    onEvent: (event) => {
      if (event.type === 'tool_call' && event.name === 'LongTask') controller.abort()
    },
  })
  assert.equal(result.stopReason, 'cancelled')
})
