// Offline stand-in for `codex` CLI (`codex app-server`) in tests.
// Mirrors Codex CLI v0.174+: `--version`, `login`, `logout`, and `app-server` JSON-RPC
// (`initialize`, `account/read`, `config/read`, paginated `model/list`, `thread/start`,
// `turn/start`, `turn/interrupt`, and server-initiated approval / user-input requests).
import { appendFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'

const args = process.argv.slice(2)
const stateDir = process.env.FAKE_CODEX_STATE_DIR
if (!stateDir) {
  process.stderr.write('fake codex: FAKE_CODEX_STATE_DIR is not set\n')
  process.exit(2)
}
const authFile = join(stateDir, 'auth.json')
const logFile = process.env.FAKE_CODEX_LOG
const localShim = process.env.FAKE_CODEX_LOCAL_SHIM === '1'
const activeModel = process.env.FAKE_CODEX_ACTIVE_MODEL || 'larp-daybreak-red'
const modelProvider = process.env.FAKE_CODEX_MODEL_PROVIDER || 'codex_shim'
const catalogJson = process.env.FAKE_CODEX_CATALOG_JSON

const log = (entry) => {
  if (logFile) appendFileSync(logFile, JSON.stringify(entry) + '\n')
}
log({ event: 'spawn', args })

if (args.includes('--version')) {
  process.stdout.write('codex-cli 0.174.0\n')
  process.exit(0)
}

if (args[0] === 'logout') {
  rmSync(authFile, { force: true })
  process.stdout.write('Logged out.\n')
  process.exit(0)
}

if (args[0] === 'login') {
  if (args.includes('--device-auth')) {
    process.stdout.write('Open https://auth.openai.com/device to sign in\n')
    process.stdout.write('Enter code: CODEX-1234\n')
  } else {
    process.stdout.write('Open https://auth.openai.com/oauth/authorize?state=fake to sign in\n')
  }
  await new Promise((resolve) => setTimeout(resolve, 40))
  mkdirSync(dirname(authFile), { recursive: true })
  writeFileSync(authFile, '{"email":"codex-user@example.com","planType":"pro"}')
  process.stdout.write('Login successful.\n')
  process.exit(0)
}

if (args[0] !== 'app-server') {
  process.stderr.write(`fake codex: unexpected command ${args.join(' ')}\n`)
  process.exit(1)
}

process.stdin.on('end', () => process.exit(0))

let nextServerReqId = 4000
const pendingReplies = new Map()
let activeCancel = null
let threadSeq = 1
let turnSeq = 1
let currentThreadId = ''
let currentModel = activeModel
let currentEffort = 'high'

const send = (payload) => process.stdout.write(`${JSON.stringify(payload)}\n`)
const sendNotification = (method, params) => send({ jsonrpc: '2.0', method, params })
const askClient = (method, params) =>
  new Promise((resolve) => {
    const id = nextServerReqId++
    pendingReplies.set(id, resolve)
    send({ jsonrpc: '2.0', id, method, params })
  })

const pageOneModels = [
  {
    id: 'larp-daybreak-red',
    model: 'larp-daybreak-red',
    displayName: 'Larp Daybreak Red',
    description: 'Custom codex-shim / larp model',
    isDefault: true,
    defaultReasoningEffort: 'high',
    supportedReasoningEfforts: [
      { reasoningEffort: 'low' },
      { reasoningEffort: 'medium' },
      { reasoningEffort: 'high' },
      { reasoningEffort: 'xhigh' },
    ],
    inputModalities: ['text', 'image'],
  },
  {
    id: 'gpt-6-luna',
    model: 'gpt-6-luna',
    displayName: 'GPT-6 Luna',
    defaultReasoningEffort: 'high',
    supportedReasoningEfforts: [
      { reasoningEffort: 'low' },
      { reasoningEffort: 'medium' },
      { reasoningEffort: 'high' },
      { reasoningEffort: 'xhigh' },
      { reasoningEffort: 'ultra' },
    ],
    inputModalities: ['text', 'image'],
  },
]

const pageTwoModels = [
  {
    id: 'gpt-5.3-codex-spark',
    model: 'gpt-5.3-codex-spark',
    displayName: 'GPT-5.3 Codex Spark',
    defaultReasoningEffort: 'medium',
    supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'medium' }, { reasoningEffort: 'high' }],
    inputModalities: ['text'],
  },
]

const handleTurnStart = async (request) => {
  const params = request.params ?? {}
  const threadId = params.threadId || currentThreadId || 'codex-thread-1'
  const turnId = `turn-${turnSeq++}`
  const model = params.model || currentModel
  const effort = params.effort || currentEffort
  const policy = params.approvalPolicy || 'never'
  const sandbox = params.sandboxPolicy?.type || 'dangerFullAccess'
  const inputs = Array.isArray(params.input) ? params.input : []
  const text = inputs
    .filter((i) => i?.type === 'text' && typeof i.text === 'string')
    .map((i) => i.text)
    .join('\n')
  const imageCount = inputs.filter((i) => i?.type === 'image').length

  currentModel = model
  currentEffort = effort
  log({ event: 'turn_start', threadId, turnId, model, effort, policy, sandbox, imageCount })

  send({ jsonrpc: '2.0', id: request.id, result: { turn: { id: turnId } } })
  sendNotification('turn/started', { threadId, turn: { id: turnId } })

  if (text.includes('__SLOW__')) {
    sendNotification('item/started', {
      threadId,
      item: { id: 'cmd-slow-1', type: 'commandExecution', command: 'sleep 30', status: 'inProgress' },
    })
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        activeCancel = null
        resolve('done')
      }, 5_000)
      activeCancel = () => {
        clearTimeout(timer)
        activeCancel = null
        resolve('interrupted')
      }
    })
    sendNotification('turn/completed', { threadId, turn: { id: turnId, status: 'interrupted' } })
    return
  }

  let permLabel = 'no-perm'
  if (text.includes('__ASK_EXEC__')) {
    const res = await askClient('item/commandExecution/requestApproval', {
      threadId,
      turnId,
      itemId: 'cmd-perm-1',
      command: 'npm test',
      reason: 'Run unit tests',
    })
    permLabel = res?.result?.decision ?? 'none'
  } else if (text.includes('__ASK_EDIT__')) {
    const file = text.includes('__OUTSIDE__') ? '../outside.ts' : 'src/app.ts'
    const res = await askClient('item/fileChange/requestApproval', {
      threadId,
      turnId,
      itemId: 'edit-perm-1',
      reason: `Edit ${file}`,
      fileChanges: { [file]: { type: 'update' } },
    })
    permLabel = res?.result?.decision ?? 'none'
  } else if (text.includes('__ASK_QUESTION__')) {
    const res = await askClient('item/tool/requestUserInput', {
      threadId,
      turnId,
      questions: [
        {
          id: 'fmt',
          header: 'Output Format',
          question: 'Choose a format',
          options: [{ label: 'JSON' }, { label: 'YAML' }],
        },
      ],
    })
    permLabel = res?.result?.answers?.fmt?.answers?.[0] ?? 'unanswered'
  }

  sendNotification('item/reasoning/summaryTextDelta', {
    threadId,
    itemId: 'rs-1',
    delta: `Codex thinking on ${model} (${effort})`,
  })
  sendNotification('turn/plan/updated', {
    threadId,
    plan: [
      { step: 'Inspect workspace', status: 'completed' },
      { step: 'Verify tests', status: 'inProgress' },
    ],
  })
  sendNotification('item/started', {
    threadId,
    item: { id: 'cmd-1', type: 'commandExecution', command: 'git status', cwd: params.cwd, status: 'inProgress' },
  })
  sendNotification('item/commandExecution/outputDelta', {
    threadId,
    itemId: 'cmd-1',
    delta: 'On branch main\n',
  })
  sendNotification('item/completed', {
    threadId,
    item: {
      id: 'cmd-1',
      type: 'commandExecution',
      command: 'git status',
      cwd: params.cwd,
      status: 'completed',
      aggregatedOutput: 'On branch main',
      exitCode: 0,
    },
  })
  sendNotification('item/completed', {
    threadId,
    item: {
      id: 'fc-1',
      type: 'fileChange',
      status: 'completed',
      changes: [{ path: 'src/demo.ts', diff: '+export const ok = true' }],
    },
  })
  sendNotification('thread/tokenUsage/updated', {
    threadId,
    tokenUsage: {
      last: {
        inputTokens: 210,
        outputTokens: 75,
        cachedInputTokens: 40,
        reasoningOutputTokens: 25,
        totalTokens: 285,
      },
    },
  })
  const replyText = `codex[model=${model},effort=${effort},policy=${policy},sandbox=${sandbox},perm=${permLabel},imgs=${imageCount}]: ${text}`
  sendNotification('item/agentMessage/delta', {
    threadId,
    itemId: 'msg-1',
    delta: replyText,
  })
  sendNotification('item/completed', {
    threadId,
    item: { id: 'msg-1', type: 'agentMessage', text: replyText },
  })
  sendNotification('turn/completed', { threadId, turn: { id: turnId, status: 'completed' } })
}

createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return
  const message = JSON.parse(line)

  if (message.id !== undefined && message.method === undefined) {
    const resolver = pendingReplies.get(message.id)
    if (resolver) {
      pendingReplies.delete(message.id)
      resolver(message)
    }
    return
  }

  if (message.method === 'initialized') return

  const reply = (value) => send({ jsonrpc: '2.0', id: message.id, ...value })

  switch (message.method) {
    case 'initialize':
      log({ event: 'initialize', params: message.params })
      reply({ result: { serverInfo: { name: 'codex-app-server', version: '0.174.0' } } })
      break
    case 'account/read':
      if (localShim) {
        reply({ result: { account: null, requiresOpenaiAuth: false } })
      } else if (existsSync(authFile)) {
        reply({
          result: {
            account: { type: 'chatgpt', email: 'codex-user@example.com', planType: 'pro' },
            requiresOpenaiAuth: true,
          },
        })
      } else {
        reply({ result: { account: null, requiresOpenaiAuth: true } })
      }
      break
    case 'config/read':
      reply({
        result: {
          config: {
            model: activeModel,
            model_provider: modelProvider,
            ...(catalogJson ? { model_catalog_json: catalogJson } : {}),
          },
        },
      })
      break
    case 'model/list': {
      const cursor = message.params?.cursor
      if (!cursor) {
        reply({ result: { data: pageOneModels, nextCursor: 'page-2' } })
      } else if (cursor === 'page-2') {
        reply({ result: { data: pageTwoModels, nextCursor: null } })
      } else {
        reply({ result: { data: [], nextCursor: null } })
      }
      break
    }
    case 'thread/start':
      currentThreadId = `codex-thread-${threadSeq++}`
      log({ event: 'thread_start', params: message.params })
      reply({
        result: {
          thread: { id: currentThreadId },
          model: message.params?.model ?? activeModel,
          reasoningEffort: 'high',
        },
      })
      break
    case 'turn/start':
      void handleTurnStart(message)
      break
    case 'turn/interrupt':
      activeCancel?.()
      reply({ result: {} })
      break
    default:
      reply({ error: { code: -32601, message: `Unknown method ${message.method}` } })
  }
})
