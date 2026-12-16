import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { Plugin } from '@opencode/plugin'
import { createOpenCodePlugin } from '../opencode/index.ts'

const FAKE_AGY = [process.execPath, join(import.meta.dirname, 'fixtures', 'fake-agy.mjs')] as const
const FAKE_KIRO = [process.execPath, join(import.meta.dirname, 'fixtures', 'fake-kiro.mjs')] as const

interface RegisteredTool {
  name: string
  options?: { namespace?: string }
  execute: (input: unknown, ctx: Record<string, unknown>) => Promise<{ content: string }>
}

interface RegisteredCommand {
  name: string
  execute: (input: { sessionID: string; prompt: { text: string }; delivery: unknown }) => Promise<void>
}

async function setupOpenCode(context: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'agent-bridge-oc-'))
  const profileDir = join(root, 'agy-profile')
  const kiroStateDir = join(root, 'kiro-state')
  const workspaceDir = join(root, 'workspace')
  mkdirSync(kiroStateDir, { recursive: true })
  mkdirSync(workspaceDir, { recursive: true })

  const tools = new Map<string, RegisteredTool>()
  const commands = new Map<string, RegisteredCommand>()
  const syntheticMessages: string[] = []
  const assertedPermissions: Record<string, unknown>[] = []
  const createdForms: { id: string; title: string; answer: Record<string, unknown> }[] = []
  let nextFormChoice: Record<string, unknown> = { choice: 'opt_json' }

  const ctx = {
    location: { directory: workspaceDir },
    session: {
      synthetic: async ({ text }: { sessionID: string; text: string }) => {
        syntheticMessages.push(text)
      },
      form: {
        create: async ({ title }: { sessionID: string; title: string; fields: unknown[] }) => {
          const id = `form-${createdForms.length + 1}`
          createdForms.push({ id, title, answer: { ...nextFormChoice } })
          return { id }
        },
        get: async ({ formID }: { sessionID: string; formID: string }) => {
          const form = createdForms.find((entry) => entry.id === formID)
          return { state: { status: 'answered', answer: form?.answer ?? {} } }
        },
        cancel: async () => undefined,
      },
    },
    permission: {
      assert: async (input: Record<string, unknown>) => {
        assertedPermissions.push(input)
      },
    },
    command: {
      transform: async (fn: (editor: { add: (cmd: RegisteredCommand) => void }) => void) => {
        fn({
          add: (cmd) => {
            commands.set(cmd.name, cmd)
          },
        })
      },
    },
    tool: {
      transform: async (fn: (editor: { namespace: (ns: unknown) => void; add: (tool: RegisteredTool) => void }) => void) => {
        fn({
          namespace: () => undefined,
          add: (tool) => {
            const fullName = tool.options?.namespace ? `${tool.options.namespace}_${tool.name}` : tool.name
            tools.set(fullName, tool)
          },
        })
      },
    },
  } as unknown as Plugin.Context

  const plugin = createOpenCodePlugin({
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

  const makeToolCtx = () => ({
    sessionID: 'oc-session-1',
    agent: 'build',
    messageID: 'msg-1',
    id: 'call-1',
    signal: new AbortController().signal,
    progress: async () => undefined,
  })

  return {
    tools,
    commands,
    syntheticMessages,
    assertedPermissions,
    createdForms,
    setNextFormAnswer: (answer: Record<string, unknown>) => {
      nextFormChoice = answer
    },
    makeToolCtx,
  }
}

test('OpenCode plugin registers agy and kiro tools and slash commands', async (context) => {
  const { tools, commands } = await setupOpenCode(context)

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
})

test('OpenCode plugin delegates agy and kiro tasks via tools and bridges permissions natively', async (context) => {
  const { tools, assertedPermissions, createdForms, setNextFormAnswer, makeToolCtx } = await setupOpenCode(context)
  const toolCtx = makeToolCtx()

  // Sign in to isolated Antigravity profile via tools.
  const start = JSON.parse((await tools.get('agy_login_start')!.execute({}, toolCtx)).content) as { url: string }
  assert.match(start.url, /accounts\.google\.com/)
  const done = JSON.parse((await tools.get('agy_login_submit')!.execute({ code: 'fake-auth-code' }, toolCtx)).content) as {
    ok: boolean
  }
  assert.equal(done.ok, true)

  // Normal supervised tool call routes through OpenCode's native `ctx.permission.assert`.
  const execRun = JSON.parse(
    (await tools.get('agy_run')!.execute({ prompt: '__ASK_EXEC__', model: 'gemini-4-carbon' }, toolCtx)).content,
  ) as { text: string; sessionId: string }
  assert.equal(assertedPermissions.length, 1)
  assert.equal(assertedPermissions[0]?.action, 'antigravity.execute')
  assert.match(execRun.text, /allow_once/)

  // Antigravity `interaction_` question uses an OpenCode choice form instead of `permission.assert`.
  setNextFormAnswer({ choice: 'opt_yaml' })
  const questionRun = JSON.parse(
    (await tools.get('agy_run')!.execute({ prompt: '__ASK_QUESTION__', sessionId: execRun.sessionId }, toolCtx)).content,
  ) as { text: string }
  assert.equal(createdForms.length, 1)
  assert.match(questionRun.text, /opt_yaml/)

  // Sign in to Kiro and run a Kiro ACP v3 task.
  await tools.get('kiro_login')!.execute({}, toolCtx)
  await new Promise((resolve) => setTimeout(resolve, 120))
  const kiroRun = JSON.parse(
    (await tools.get('kiro_run')!.execute({ prompt: 'Inspect app', agent: 'reviewer', model: 'claude-sonnet-5.5' }, toolCtx)).content,
  ) as { text: string }
  assert.match(kiroRun.text, /agent=reviewer,model=claude-sonnet-5\.5/)
})

test('OpenCode direct /agy and /kiro slash commands run without a host LLM turn and reuse warm sessions', async (context) => {
  const { tools, commands, syntheticMessages, makeToolCtx } = await setupOpenCode(context)
  const toolCtx = makeToolCtx()

  await tools.get('agy_login_start')!.execute({}, toolCtx)
  await tools.get('agy_login_submit')!.execute({ code: 'fake-auth-code' }, toolCtx)

  await commands.get('agy')!.execute({
    sessionID: 'oc-s1',
    prompt: { text: '/agy --model gemini-4-carbon hello direct' },
    delivery: undefined,
  })
  for (let i = 0; i < 40 && syntheticMessages.length < 1; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  assert.equal(syntheticMessages.length, 1)
  assert.match(syntheticMessages[0] ?? '', /agy\[gemini-4-carbon\/high\/no-perm\]: hello direct/)

  // Second /agy call automatically continues the same warm ACP session.
  await commands.get('agy')!.execute({
    sessionID: 'oc-s1',
    prompt: { text: '/agy second turn' },
    delivery: undefined,
  })
  for (let i = 0; i < 40 && syntheticMessages.length < 2; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  assert.equal(syntheticMessages.length, 2)
  assert.match(syntheticMessages[1] ?? '', /agy-1/)
  assert.match(syntheticMessages[1] ?? '', /agy\[gemini-4-carbon\/high\/no-perm\]: second turn/)
})
