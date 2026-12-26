// Offline stand-in for `kiro-cli` in tests.
// Mirrors T3 Code's Kiro CLI v3 contract: `--version`, `whoami --format json`,
// `chat --list-models --format json`, `login --use-device-flow`, and `acp --agent-engine=v3 --auth-method=cli`.
import { appendFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'

const args = process.argv.slice(2)
const stateDir = process.env.FAKE_KIRO_STATE_DIR
if (!stateDir) {
  process.stderr.write('fake kiro: FAKE_KIRO_STATE_DIR is not set\n')
  process.exit(2)
}
const authFile = join(stateDir, 'auth.json')
const logFile = process.env.FAKE_KIRO_LOG
const mode = process.env.FAKE_KIRO_MODE ?? 'ok'

const log = (entry) => {
  if (logFile) appendFileSync(logFile, JSON.stringify(entry) + '\n')
}
log({ event: 'spawn', args })

if (args.includes('--version')) {
  process.stdout.write('kiro-cli 3.10.1\n')
  process.exit(0)
}

if (args[0] === 'whoami') {
  if (!existsSync(authFile)) {
    process.stdout.write('{"account":null}\n')
    process.exit(1)
  }
  // Identity Center logins follow JSON with a plain-text Profile block; test parser handles it.
  process.stdout.write('{"accountType":"SocialGoogle","provider":"Google","email":"kiro-user@example.com"}\nProfile: default\n')
  process.exit(0)
}

if (args[0] === 'chat' && args.includes('--list-models')) {
  if (!existsSync(authFile)) {
    // Real kiro-cli starts a browser login if called signed out — tests assert we never call this signed out.
    log({ event: 'unexpected_list_models_while_signed_out' })
    process.exit(2)
  }
  process.stdout.write(
    JSON.stringify({
      default_model: 'auto',
      models: [
        { model_id: 'auto', model_name: 'Auto', context_window_tokens: 200000 },
        { model_id: 'claude-sonnet-5.6', model_name: 'claude-sonnet-5.6', context_window_tokens: 1000000 },
        { model_id: 'claude-sonnet-5.5', model_name: 'Claude Sonnet 5.5', context_window_tokens: 1000000 },
        { model_id: 'claude-opus-5.5', model_name: 'Claude Opus 5.5', context_window_tokens: 1000000 },
        { model_id: 'claude-haiku-5.5', model_name: 'Claude Haiku 5.5', context_window_tokens: 500000 },
      ],
    }) + '\n',
  )
  process.exit(0)
}

if (args[0] === 'logout') {
  rmSync(authFile, { force: true })
  process.stdout.write('Logged out.\n')
  process.exit(0)
}

if (args[0] === 'login') {
  process.stdout.write('Open https://view.awsapps.com/start/#/device to authorize Kiro\n')
  process.stdout.write('Enter code: ABCD-EFGH\n')
  await new Promise((resolve) => setTimeout(resolve, 60))
  if (mode === 'login-fail') {
    process.stderr.write('device authorization expired\n')
    process.exit(1)
  }
  mkdirSync(dirname(authFile), { recursive: true })
  writeFileSync(authFile, '{"email":"kiro-user@example.com"}')
  process.stdout.write('Logged in successfully.\n')
  process.exit(0)
}

if (args[0] !== 'acp') {
  process.stderr.write(`fake kiro: unexpected command ${args.join(' ')}\n`)
  process.exit(1)
}

process.stdin.on('end', () => process.exit(0))

let currentAgent = 'default'
let currentModel = 'auto'
let currentEffort = 'high'
let currentAutopilot = 'on'
let nextAgentRequestId = 2000
const pendingReplies = new Map()
let activeCancel = null

const send = (payload) => process.stdout.write(`${JSON.stringify(payload)}\n`)
const sendNotification = (method, params) => send({ jsonrpc: '2.0', method, params })
const askClient = (method, params) =>
  new Promise((resolve) => {
    const id = nextAgentRequestId++
    pendingReplies.set(id, resolve)
    send({ jsonrpc: '2.0', id, method, params })
  })

const buildConfigOptions = ({ includeModel = true } = {}) => {
  const list = [
    {
      id: 'mode',
      name: 'Agent',
      type: 'select',
      currentValue: currentAgent,
      options: [
        { value: 'default', name: 'Kiro Default' },
        { value: 'reviewer', name: 'Code Reviewer', description: 'Read-heavy review agent' },
      ],
    },
    {
      id: 'autopilot',
      name: 'Autopilot',
      type: 'select',
      currentValue: currentAutopilot,
      options: [
        { value: 'on', name: 'On' },
        { value: 'off', name: 'Off' },
      ],
    },
  ]
  if (includeModel) {
    list.push({
      id: 'model',
      name: 'Model',
      type: 'select',
      currentValue: currentModel,
      options: [
        { value: 'auto', name: 'Auto' },
        { value: 'claude-sonnet-5.6', name: 'claude-sonnet-5.6' },
        { value: 'claude-sonnet-5.5', name: 'Claude Sonnet 5.5' },
        { value: 'claude-opus-5.5', name: 'Claude Opus 5.5' },
        { value: 'claude-haiku-5.5', name: 'Claude Haiku 5.5' },
      ],
    })
  }
  if (currentModel !== 'auto') {
    list.push({
      id: 'effortLevel',
      name: 'Reasoning',
      type: 'select',
      currentValue: currentEffort,
      options: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
        { value: 'xhigh', name: 'Extra High' },
        { value: 'max', name: 'Max' },
      ],
    })
  }
  return list
}

const handlePrompt = async (request) => {
  const sessionId = request.params?.sessionId ?? 'kiro-session-1'
  const text = request.params?.prompt?.[0]?.text ?? ''

  if (text.includes('__SLOW__')) {
    sendNotification('session/update', {
      sessionId,
      update: { sessionUpdate: 'tool_call', toolCallId: 'slow-1', title: 'Long task', kind: 'other', status: 'in_progress' },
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
    send({ jsonrpc: '2.0', id: request.id, result: { stopReason: 'cancelled' } })
    return
  }

  if (text.includes('__ACTIVE_STREAM__')) {
    // Emits periodic activity chunks over 600ms (exceeding a short 300ms stall window) plus an optional extension call.
    const extReply = await askClient('_kiro/compaction/select', { sessionId })
    const extCode = extReply?.error?.code ?? 0
    for (let step = 1; step <= 4; step += 1) {
      await new Promise((resolve) => setTimeout(resolve, 140))
      sendNotification('session/update', {
        sessionId,
        update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: `step-${step} ` } },
      })
    }
    sendNotification('session/update', {
      sessionId,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `stream-ok[ext=${extCode}]` } },
    })
    send({ jsonrpc: '2.0', id: request.id, result: { stopReason: 'end_turn' } })
    return
  }

  let decisionLabel = 'no-perm'
  if (text.includes('__ALLOW_ALWAYS_ONLY__')) {
    const res = await askClient('session/request_permission', {
      sessionId,
      toolCall: {
        toolCallId: 'kiro-perm-1',
        title: 'Write workspace file',
        kind: 'edit',
        locations: [{ path: 'src/index.ts' }],
      },
      options: [
        { optionId: 'allow_always', name: 'Always allow', kind: 'allow_always' },
        { optionId: 'reject_once', name: 'Deny', kind: 'reject_once' },
      ],
    })
    decisionLabel = res?.result?.outcome?.optionId ?? res?.result?.outcome?.outcome ?? 'none'
  } else if (text.includes('__CLOUD_AND_DIFF__')) {
    sendNotification('session/update', {
      sessionId,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'cloud-1',
        title: 'Fetch cloud config',
        kind: 'fetch',
        status: 'in_progress',
        _meta: { kiro: { toolId: 'fetch_cloud_config' } },
      },
    })
    sendNotification('session/update', {
      sessionId,
      update: { sessionUpdate: 'tool_call_update', toolCallId: 'cloud-1', status: 'completed' },
    })
    sendNotification('session/update', {
      sessionId,
      update: {
        sessionUpdate: 'plan_update',
        entries: [{ content: 'Check logs', status: 'completed' }],
      },
    })
    sendNotification('session/update', {
      sessionId,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'diff-1',
        title: 'Edit file',
        kind: 'edit',
        status: 'completed',
        content: [{ type: 'diff', path: 'file:///c%3A/Users/demo/fetch-opgg.ts', oldText: 'a', newText: 'b' }],
      },
    })
  } else if (text.includes('__HOOK_AND_EXIT__')) {
    sendNotification('session/update', {
      sessionId,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'hook-1',
        title: 'ContextualHookInvoked',
        kind: 'other',
        status: 'completed',
        rawInput: { file: 'orca-agent-status.json' },
      },
    })
    sendNotification('session/update', {
      sessionId,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'shell-fail-1',
        title: 'Run failing command',
        kind: 'execute',
        status: 'in_progress',
        rawInput: { command: 'node missing.js' },
      },
    })
    sendNotification('session/update', {
      sessionId,
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'shell-fail-1',
        status: 'failed',
        content: [{ type: 'content', content: { type: 'text', text: 'Cannot find module missing.js' } }],
        rawOutput: {
          items: [
            {
              Text: 'Stdout:\nCannot find module missing.js\n\nExit Code: 1',
            },
          ],
        },
      },
    })
  } else if (text.includes('__TURN_REVIEW__')) {
    const res = await askClient('session/request_permission', {
      sessionId,
      toolCall: {
        toolCallId: 'kiro-review-1',
        title: 'Review changes',
        kind: 'other',
      },
      _meta: {
        kiro: {
          type: 'turn_approval',
          files: ['src/a.ts', { path: 'file://src/b.ts' }, 'file:///c%3A/Users/demo/c.ts'],
        },
      },
      options: [
        { optionId: 'accept_changes', name: 'Accept changes', kind: 'allow_once' },
        { optionId: 'reject_changes', name: 'Reject changes', kind: 'reject_once' },
      ],
    })
    decisionLabel = res?.result?.outcome?.optionId ?? res?.result?.outcome?.outcome ?? 'none'
  }

  sendNotification('session/update', {
    sessionId,
    update: {
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text: `Kiro thinking on ${currentModel} (${currentEffort})` },
    },
  })
  sendNotification('session/update', {
    sessionId,
    update: {
      sessionUpdate: 'tool_call',
      toolCallId: 'ktc-1',
      title: 'Kiro file scan',
      kind: 'read',
      status: 'in_progress',
      rawInput: { path: 'src/index.ts' },
    },
  })
  sendNotification('session/update', {
    sessionId,
    update: {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'ktc-1',
      title: 'Kiro file scan',
      kind: 'read',
      status: 'completed',
      rawOutput: { output: 'Scanned 3 files' },
    },
  })
  sendNotification('session/update', {
    sessionId,
    update: {
      sessionUpdate: 'agent_message_chunk',
      content: {
        type: 'text',
        text: `kiro[agent=${currentAgent},model=${currentModel},effort=${currentEffort},autopilot=${currentAutopilot},perm=${decisionLabel}]: ${text}`,
      },
    },
  })
  send({ jsonrpc: '2.0', id: request.id, result: { stopReason: 'end_turn' } })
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

  if (message.method === 'session/cancel') {
    activeCancel?.()
    return
  }

  const reply = (value) => send({ jsonrpc: '2.0', id: message.id, ...value })

  switch (message.method) {
    case 'initialize':
      log({ event: 'initialize', params: message.params })
      reply({
        result: {
          protocolVersion: 1,
          agentCapabilities: { _meta: { kiro: { extensionMethods: ['_kiro/session/compact'] } } },
          agentInfo: { name: 'Fake Kiro ACP v3', version: '3.10.1' },
        },
      })
      break
    case '_kiro/config/template':
      reply({ result: { configOptions: buildConfigOptions({ includeModel: false }) } })
      break
    case 'session/new':
      if (!existsSync(authFile)) {
        reply({ error: { code: -32000, message: 'Authentication required' } })
        break
      }
      // Mirror Kiro v3: model option arrives immediately via `config_option_update` as well.
      reply({ result: { sessionId: 'kiro-session-1', configOptions: buildConfigOptions({ includeModel: true }) } })
      break
    case 'session/set_config_option': {
      const configId = message.params?.configId
      const value = String(message.params?.value ?? '')
      log({ event: 'set_config_option', configId, value })
      if (configId === 'mode') {
        currentAgent = value
        // Real Kiro resets model when agent changes; verifies client applies agent BEFORE model.
        currentModel = 'auto'
      } else if (configId === 'model') {
        currentModel = value
        // Mirror Kiro 2.32: emit fresher `config_option_update` right before answering without `model`.
        sendNotification('session/update', {
          sessionId: message.params?.sessionId ?? 'kiro-session-1',
          update: { sessionUpdate: 'config_option_update', configOptions: buildConfigOptions({ includeModel: true }) },
        })
        reply({ result: { configOptions: buildConfigOptions({ includeModel: false }) } })
        break
      } else if (configId === 'effortLevel') {
        currentEffort = value
      } else if (configId === 'autopilot') {
        currentAutopilot = value
      }
      reply({ result: { configOptions: buildConfigOptions({ includeModel: true }) } })
      break
    }
    case 'session/prompt':
      log({ event: 'prompt', blocks: message.params?.prompt })
      void handlePrompt(message)
      break
    case 'session/close':
      reply({ result: {} })
      break
    default:
      reply({ error: { code: -32601, message: `Unknown method ${message.method}` } })
  }
})
