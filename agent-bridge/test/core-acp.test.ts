import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { parseBridgeCommand } from '../core/bridge.ts'
import { evaluatePermissionPolicy, isPathWithinWorkspace, parsePermissionPrompt } from '../core/permissions.ts'
import { antigravityProfileDir } from '../core/profile.ts'
import { createAntigravityProvider } from '../core/providers/antigravity.ts'
import type { PermissionPrompt, TurnEvent } from '../core/types.ts'

const FAKE_AGY = [process.execPath, join(import.meta.dirname, 'fixtures', 'fake-agy.mjs')] as const

function setupAntigravity(context: TestContext, extraEnv: NodeJS.ProcessEnv = {}) {
  const root = mkdtempSync(join(tmpdir(), 'agent-bridge-agy-core-'))
  const profileDir = join(root, 'profile')
  const workspaceDir = join(root, 'workspace')
  mkdirSync(workspaceDir, { recursive: true })
  const launches = join(root, 'launches.jsonl')

  const provider = createAntigravityProvider({
    command: FAKE_AGY,
    profileDir,
    env: { ...process.env, ...extraEnv, FAKE_AGY_LOG: launches },
    clientInfo: { name: 'claude-mods-agent-bridge', version: '0.2.0-test' },
    waits: { reply: 5_000, link: 5_000, signIn: 5_000, prompt: 10_000, idle: 60_000 },
  })

  context.after(async () => {
    await provider.closeAll()
    rmSync(root, { recursive: true, force: true })
  })

  const readLaunches = () =>
    readFileSync(launches, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { args: string[]; env: Record<string, string | null> })

  const signIn = async () => {
    await provider.loginStart()
    const submitted = await provider.loginSubmit('fake-auth-code')
    assert.equal(submitted.ok, true)
  }

  return { provider, profileDir, workspaceDir, readLaunches, signIn }
}

test('default isolated profile honours AGENT_BRIDGE_HOME instead of ~/.gemini', () => {
  const dir = antigravityProfileDir({ AGENT_BRIDGE_HOME: '/custom/bridge' })
  assert.equal(dir, join('/custom/bridge', 'antigravity'))
})

test('isolates agy CLI profile and env matching T3 Code, and discovers models when signed in', async (context) => {
  const { provider, profileDir, readLaunches, signIn } = setupAntigravity(context, {
    GEMINI_API_KEY: 'must-be-stripped',
    GOOGLE_API_KEY: 'must-be-stripped',
    BROWSER: 'must-be-stripped',
  })

  const before = await provider.status()
  assert.equal(before.installed, true)
  assert.equal(before.signedIn, false)
  assert.equal(before.profileDir, profileDir)

  const launch = readLaunches()[0]
  assert.ok(launch)
  assert.deepEqual(launch.args, ['acp', '--gemini-dir', profileDir, '--app-data-dir', 'antigravity-acp'])
  assert.equal(launch.env.GEMINI_HOME, profileDir)
  assert.equal(launch.env.SSH_CONNECTION, '127.0.0.1 0 127.0.0.1 0')
  assert.equal(launch.env.AGY_ACP_FORCE_FILE_STORAGE, '1')
  assert.equal(launch.env.AGY_CLI_DISABLE_AUTO_UPDATE, 'true')
  assert.equal(launch.env.GEMINI_API_KEY, null)
  assert.equal(launch.env.GOOGLE_API_KEY, null)
  assert.equal(launch.env.BROWSER, null)

  await signIn()
  const after = await provider.status()
  assert.equal(after.signedIn, true)
  assert.equal(after.defaultModel, 'gemini-4-neon')
  assert.deepEqual(
    after.models?.map((m) => m.id),
    ['gemini-helium', 'gemini-4-neon', 'gemini-4-carbon', 'claude-sonnet-5.5'],
  )
  const helium = after.models?.find((m) => m.id === 'gemini-helium')
  assert.deepEqual(helium?.effortLevels, ['low', 'medium', 'high', 'xhigh'])
  assert.equal(helium?.contextWindow, 1_048_576)
  assert.equal(helium?.maxOutputTokens, 65_536)
  assert.deepEqual(helium?.input, ['text', 'image'])
  assert.deepEqual(after.models?.[1]?.effortLevels, ['low', 'high', 'xhigh'])
  assert.deepEqual(after.models?.[3]?.effortLevels, ['low', 'medium', 'high'])

  // Disconnecting removes ONLY the isolated token and transitions status back to signed out.
  const loggedOut = await provider.logout()
  assert.equal(loggedOut.ok, true)
  const afterLogout = await provider.status()
  assert.equal(afterLogout.signedIn, false)
})

test('runs multi-turn ACP tasks on a warm session with model/effort switching and streaming events', async (context) => {
  const { provider, workspaceDir, signIn } = setupAntigravity(context)
  await signIn()

  const events: TurnEvent[] = []
  const first = await provider.runTurn({
    prompt: 'Explain the repo',
    cwd: workspaceDir,
    model: 'gemini-4-carbon',
    effort: 'xhigh',
    onEvent: (event) => events.push(event),
  })

  assert.equal(first.provider, 'antigravity')
  assert.equal(first.model, 'gemini-4-carbon')
  assert.equal(first.effort, 'xhigh')
  assert.equal(first.text, 'agy[gemini-4-carbon/xhigh/no-perm]: Explain the repo')
  assert.equal(first.thoughts, 'Thinking on gemini-4-carbon')
  assert.equal(first.toolCalls.length, 1)
  assert.equal(first.toolCalls[0]?.output, 'README lines: 42')
  assert.deepEqual(first.toolCalls[0]?.input, { path: 'README.md' })
  assert.equal(first.usage?.inputTokens, 120)
  assert.equal(first.usage?.thoughtTokens, 15)
  assert.ok(events.some((e) => e.type === 'tool_call' && e.title === 'Inspect workspace'))
  assert.equal(provider.listSessions().length, 1)

  // Continuing the same warm session keeps the chosen model without respawning.
  const second = await provider.runTurn({
    prompt: 'Follow up',
    cwd: workspaceDir,
    sessionId: first.sessionId,
  })
  assert.equal(second.sessionId, first.sessionId)
  assert.equal(second.text, 'agy[gemini-4-carbon/xhigh/no-perm]: Follow up')
  assert.equal(provider.listSessions()[0]?.turns, 2)
})

test('enforces all 4 permission modes and always prompts on interaction_ user questions', async (context) => {
  const { provider, workspaceDir, signIn } = setupAntigravity(context)
  await signIn()

  // Reads inside workspace are auto-allowed even in supervised and read-only modes.
  const readResult = await provider.runTurn({
    prompt: '__ASK_READ__',
    cwd: workspaceDir,
    permissionMode: 'read-only',
    onPermission: async () => {
      throw new Error('Workspace read should be auto-allowed without prompting')
    },
  })
  assert.match(readResult.text, /allow_once/)

  // Edits are denied in read-only mode without prompting.
  const deniedEdit = await provider.runTurn({
    prompt: '__ASK_EDIT__',
    cwd: workspaceDir,
    permissionMode: 'read-only',
    onPermission: async () => {
      throw new Error('Edit in read-only mode should be denied without prompting')
    },
  })
  assert.match(deniedEdit.text, /reject_once/)

  // Edits inside workspace are auto-allowed in auto-edits, while out-of-workspace edits still ask.
  const allowedEdit = await provider.runTurn({
    prompt: '__ASK_EDIT__',
    cwd: workspaceDir,
    permissionMode: 'auto-edits',
    onPermission: async () => {
      throw new Error('In-workspace edit should be auto-allowed in auto-edits mode')
    },
  })
  assert.match(allowedEdit.text, /allow_once/)

  const prompted: PermissionPrompt[] = []
  const outsideEdit = await provider.runTurn({
    prompt: '__ASK_EDIT__ __OUTSIDE__',
    cwd: workspaceDir,
    permissionMode: 'auto-edits',
    onPermission: async (prompt) => {
      prompted.push(prompt)
      return { outcome: 'selected', optionId: 'reject_once' }
    },
  })
  assert.equal(prompted.length, 1)
  assert.match(outsideEdit.text, /reject_once/)

  // Shell commands surface agy.security.warning in supervised mode and can be remembered for the session.
  const execPrompts: PermissionPrompt[] = []
  const execTurn = await provider.runTurn({
    prompt: '__ASK_EXEC__',
    cwd: workspaceDir,
    permissionMode: 'supervised',
    onPermission: async (prompt) => {
      execPrompts.push(prompt)
      return { outcome: 'selected', optionId: 'allow_once', rememberForSession: true }
    },
  })
  assert.equal(execPrompts.length, 1)
  assert.equal(execPrompts[0]?.command, 'npm test')
  assert.equal(execPrompts[0]?.options[0]?.warning, 'Runs a shell command')
  assert.match(execTurn.text, /allow_once/)

  // Antigravity interaction_ questions ALWAYS prompt the user even in full-access mode.
  const questions: PermissionPrompt[] = []
  const questionTurn = await provider.runTurn({
    prompt: '__ASK_QUESTION__',
    cwd: workspaceDir,
    permissionMode: 'full-access',
    onPermission: async (prompt) => {
      questions.push(prompt)
      return { outcome: 'selected', optionId: 'opt_yaml' }
    },
  })
  assert.equal(questions.length, 1)
  assert.equal(questions[0]?.isUserQuestion, true)
  assert.match(questionTurn.text, /opt_yaml/)
})

test('cancels an active Antigravity prompt via AbortSignal', async (context) => {
  const { provider, workspaceDir, signIn } = setupAntigravity(context)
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

test('path containment blocks traversal outside workspace and parses slash commands', () => {
  const root = mkdtempSync(join(tmpdir(), 'agent-bridge-path-'))
  try {
    const inside = join(root, 'nested', 'file.ts')
    mkdirSync(join(root, 'nested'), { recursive: true })
    writeFileSync(inside, '')
    assert.equal(isPathWithinWorkspace('nested/file.ts', root), true)
    assert.equal(isPathWithinWorkspace('../escape.ts', root), false)

    const raw = {
      toolCall: { toolCallId: 'x', kind: 'edit', locations: [{ path: '../escape.ts' }] },
      options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }],
    }
    const prompt = parsePermissionPrompt('antigravity', 'agy-1', raw)
    assert.equal(
      evaluatePermissionPolicy({ mode: 'auto-edits', cwd: root, prompt, raw, sessionApproved: false }),
      'ask',
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }

  assert.deepEqual(
    parseBridgeCommand('--model gemini-4-neon --effort xhigh --mode auto-edits --new fix "the bug"'),
    {
      action: 'run',
      prompt: 'fix the bug',
      model: 'gemini-4-neon',
      effort: 'xhigh',
      permissionMode: 'auto-edits',
      freshSession: true,
    },
  )
  assert.deepEqual(parseBridgeCommand('models'), { action: 'models' })
  assert.deepEqual(parseBridgeCommand('close agy-1'), { action: 'close', sessionId: 'agy-1' })
})
