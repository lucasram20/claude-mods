// Offline stand-in for `claude` CLI in tests.
// Mirrors Claude Code v2.1.357: `--version`, `auth status`, `auth login`, `auth logout`,
// and bidirectional `-p --input-format stream-json --output-format stream-json --verbose --include-partial-messages --permission-prompt-tool stdio`.
import { appendFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'

const args = process.argv.slice(2)
const stateDir = process.env.FAKE_CLAUDE_STATE_DIR
if (!stateDir) {
  process.stderr.write('fake claude: FAKE_CLAUDE_STATE_DIR is not set\n')
  process.exit(2)
}
const authFile = join(stateDir, 'auth.json')
const logFile = process.env.FAKE_CLAUDE_LOG
const log = (entry) => {
  if (logFile) appendFileSync(logFile, JSON.stringify(entry) + '\n')
}
log({ event: 'spawn', args })

const argValue = (flag) => {
  const idx = args.indexOf(flag)
  return idx >= 0 ? args[idx + 1] : undefined
}

if (args.includes('--version')) {
  process.stdout.write('2.1.357 (Claude Code)\n')
  process.exit(0)
}

if (args[0] === 'auth' && args[1] === 'status') {
  if (!existsSync(authFile)) {
    process.stdout.write('{"loggedIn":false}\n')
    process.exit(1)
  }
  process.stdout.write('{"loggedIn":true,"authMethod":"oauth_token","apiProvider":"firstParty"}\n')
  process.exit(0)
}

if (args[0] === 'auth' && args[1] === 'login') {
  process.stdout.write('Open https://claude.ai/oauth/authorize?state=fake to sign in\n')
  await new Promise((resolve) => setTimeout(resolve, 40))
  mkdirSync(dirname(authFile), { recursive: true })
  writeFileSync(authFile, '{"loggedIn":true}')
  process.stdout.write('Login successful.\n')
  process.exit(0)
}

if (args[0] === 'auth' && args[1] === 'logout') {
  rmSync(authFile, { force: true })
  process.stdout.write('Logged out.\n')
  process.exit(0)
}

const sessionId = argValue('--resume') ?? 'claude-sess-1'
let currentModel = argValue('--model') ?? 'opus'
const currentEffort = argValue('--effort') ?? 'default'
let currentPermissionMode = argValue('--permission-mode') ?? 'manual'
let nextCtrlId = 500
const pendingReplies = new Map()
let activeCancel = null

const send = (payload) => process.stdout.write(`${JSON.stringify(payload)}\n`)
const askHost = (request) =>
  new Promise((resolve) => {
    const requestId = `host-${nextCtrlId++}`
    pendingReplies.set(requestId, resolve)
    send({ type: 'control_request', request_id: requestId, request })
  })

const models = [
  {
    value: 'default',
    resolvedModel: 'claude-opus-5-6',
    displayName: 'Default (recommended)',
    supportsEffort: true,
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
  },
  {
    value: 'opus',
    resolvedModel: 'claude-opus-5-6',
    displayName: 'Opus 5.6',
    supportsEffort: true,
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
  },
  {
    value: 'sonnet',
    resolvedModel: 'claude-sonnet-5-6',
    displayName: 'Sonnet 5.6',
    supportsEffort: true,
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
  },
  {
    value: 'haiku',
    resolvedModel: 'claude-haiku-5-5',
    displayName: 'Haiku 5.5',
    supportsEffort: true,
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
  },
  {
    value: 'claude-haiku-4-5',
    resolvedModel: 'claude-haiku-4-5',
    displayName: 'Haiku 4.5',
  },
]

const handleUser = async (text) => {
  if (text.includes('__SLOW__')) {
    send({
      type: 'assistant',
      session_id: sessionId,
      message: {
        content: [{ type: 'tool_use', id: 'tc-slow-1', name: 'LongTask', input: {} }],
      },
    })
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        activeCancel = null
        resolve('done')
      }, 5_000)
      activeCancel = () => {
        clearTimeout(timer)
        activeCancel = null
        resolve('cancelled')
      }
    })
    send({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: '',
      stop_reason: 'cancelled',
      session_id: sessionId,
    })
    return
  }

  let permResult = 'no-perm'
  if (text.includes('__ASK_EXEC__')) {
    const resp = await askHost({
      subtype: 'can_use_tool',
      tool_name: 'Bash',
      tool_use_id: 'tu-bash-1',
      input: { command: 'npm test' },
      description: 'Run npm test',
    })
    permResult = resp?.behavior ?? 'unknown'
  } else if (text.includes('__ASK_EDIT__')) {
    const target = text.includes('__OUTSIDE__') ? '../outside.txt' : 'src/app.ts'
    const resp = await askHost({
      subtype: 'can_use_tool',
      tool_name: 'Edit',
      tool_use_id: 'tu-edit-1',
      input: { file_path: target, old_string: 'a', new_string: 'b' },
    })
    permResult = resp?.behavior ?? 'unknown'
  } else if (text.includes('__ASK_QUESTION__')) {
    const resp = await askHost({
      subtype: 'can_use_tool',
      tool_name: 'AskUserQuestion',
      tool_use_id: 'tu-q-1',
      input: { question: 'Pick a format' },
    })
    permResult = resp?.behavior ?? 'unknown'
  }

  send({
    type: 'stream_event',
    event: {
      type: 'content_block_delta',
      delta: { type: 'thinking_delta', thinking: `Claude thinking on ${currentModel} (${currentEffort})` },
    },
    session_id: sessionId,
  })
  send({
    type: 'assistant',
    session_id: sessionId,
    message: {
      content: [
        {
          type: 'tool_use',
          id: 'tc-read-1',
          name: 'Read',
          input: { file_path: 'README.md' },
        },
        {
          type: 'tool_use',
          id: 'tc-todo-1',
          name: 'TodoWrite',
          input: { todos: [{ content: 'Check docs', status: 'completed' }] },
        },
      ],
    },
  })
  send({
    type: 'user',
    session_id: sessionId,
    message: {
      content: [{ type: 'tool_result', tool_use_id: 'tc-read-1', content: 'README lines: 99', is_error: false }],
    },
  })
  const replyText = `claude[session=${sessionId},model=${currentModel},effort=${currentEffort},mode=${currentPermissionMode},perm=${permResult}]: ${text}`
  send({
    type: 'stream_event',
    event: { type: 'content_block_delta', delta: { type: 'text_delta', text: replyText } },
    session_id: sessionId,
  })
  send({
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: replyText,
    stop_reason: 'end_turn',
    session_id: sessionId,
    usage: {
      input_tokens: 150,
      output_tokens: 60,
      cache_read_input_tokens: 30,
      cache_creation_input_tokens: 10,
    },
  })
}

createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)

  if (msg.type === 'control_response') {
    const resp = msg.response
    const resolver = pendingReplies.get(resp?.request_id)
    if (resolver) {
      pendingReplies.delete(resp.request_id)
      resolver(resp.response)
    }
    return
  }

  if (msg.type === 'control_request') {
    const req = msg.request ?? {}
    const replyOk = (response) =>
      send({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response } })
    const replyErr = (error) =>
      send({ type: 'control_response', response: { subtype: 'error', request_id: msg.request_id, error } })

    if (req.subtype === 'initialize') {
      replyOk({
        models,
        agents: [{ name: 'Explore', description: 'Read-only search agent' }],
        account: { apiProvider: 'firstParty', tokenSource: 'ANTHROPIC_AUTH_TOKEN' },
      })
    } else if (req.subtype === 'set_model') {
      currentModel = String(req.model ?? currentModel)
      log({ event: 'set_model', model: currentModel })
      replyOk({ model: currentModel })
    } else if (req.subtype === 'set_permission_mode') {
      currentPermissionMode = String(req.mode ?? currentPermissionMode)
      replyOk({ mode: currentPermissionMode })
    } else if (req.subtype === 'set_effort') {
      replyErr('Unsupported control request subtype: set_effort')
    } else if (req.subtype === 'interrupt') {
      activeCancel?.()
      replyOk({})
    } else {
      replyErr(`Unsupported control request subtype: ${String(req.subtype)}`)
    }
    return
  }

  if (msg.type === 'user') {
    const text = String(msg.message?.content ?? '')
    void handleUser(text)
  }
})
