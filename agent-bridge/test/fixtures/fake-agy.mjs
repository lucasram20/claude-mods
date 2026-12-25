// Offline stand-in for `agy` in tests. Takes the same arguments and environment,
// prints the same sign-in lines, and speaks the Antigravity ACP JSON-RPC 2.0 protocol.
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'

const args = process.argv.slice(2)
const profile = process.env.GEMINI_HOME
if (!profile) {
  process.stderr.write('fake agy: GEMINI_HOME is not set\n')
  process.exit(2)
}
const tokenFile = join(profile, 'antigravity-acp', 'acp_token.json')
const mode = process.env.FAKE_AGY_MODE ?? 'ok'

if (process.env.FAKE_AGY_LOG) {
  const names = [
    'GEMINI_HOME',
    'SSH_CONNECTION',
    'AGY_ACP_FORCE_FILE_STORAGE',
    'AGY_CLI_DISABLE_AUTO_UPDATE',
    'GEMINI_API_KEY',
    'GOOGLE_API_KEY',
    'BROWSER',
  ]
  const picked = {}
  for (const name of names) picked[name] = process.env[name] ?? null
  appendFileSync(process.env.FAKE_AGY_LOG, JSON.stringify({ args, env: picked }) + '\n')
}

process.stdin.on('end', () => process.exit(0))

if (mode === 'crash') {
  process.stderr.write('fake agy crashed\n')
  process.exit(1)
}

if (args.includes('--login')) {
  process.stdout.write('Open this link in a browser to log in with Google:\n')
  process.stdout.write('  https://accounts.google.com/o/oauth2/auth?state=fake\n')
  process.stdout.write('Then paste the authorization code, or the full URL of the page you land on, and press Enter:\n')
  const code = await new Promise((resolve) => createInterface({ input: process.stdin }).once('line', resolve))
  if (code.trim() === 'fake-auth-code') {
    mkdirSync(dirname(tokenFile), { recursive: true })
    writeFileSync(tokenFile, '{"fake":true}')
    process.exit(0)
  }
  process.stdout.write('couldn\'t log in: token exchange failed: oauth2: "invalid_grant" "Malformed auth code."\n')
  process.exit(1)
}

let currentModel = 'gemini-4-neon'
let currentThought = 'high'
let nextAgentRequestId = 1000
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

const buildConfigOptions = () => {
  const list = [
    {
      id: 'model',
      name: 'Model',
      type: 'select',
      currentValue: currentModel,
      options: [
        { value: 'gemini-helium', name: 'Gemini Helium' },
        { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
        { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
        { value: 'claude-sonnet-5.5', name: 'Claude Sonnet 5.5' },
      ],
    },
  ]
  // Mirror real agy 1.5: per-model thinking tiers vary across models.
  if (currentModel === 'gemini-helium') {
    list.push({
      id: 'thought_level',
      name: 'Thinking Level',
      category: 'thought_level',
      type: 'select',
      currentValue: currentThought,
      options: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
        { value: 'xhigh', name: 'Extra' },
      ],
    })
  } else if (currentModel === 'claude-sonnet-5.5') {
    list.push({
      id: 'thought_level',
      name: 'Thinking',
      category: 'thought_level',
      type: 'select',
      currentValue: currentThought === 'xhigh' ? 'high' : currentThought,
      options: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
      ],
    })
  } else {
    list.push({
      id: 'thought_level',
      name: 'Thinking',
      category: 'thought_level',
      type: 'select',
      currentValue: currentThought,
      options: [
        { value: 'low', name: 'Low' },
        { value: 'high', name: 'High' },
        { value: 'xhigh', name: 'Extra High' },
      ],
    })
  }
  return list
}

const handlePrompt = async (request) => {
  const sessionId = request.params?.sessionId ?? 'fake-session'
  const text = request.params?.prompt?.[0]?.text ?? ''

  sendNotification('session/update', {
    sessionId,
    update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: `Thinking on ${currentModel}` } },
  })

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

  let decisionLabel = 'no-perm'
  if (text.includes('__ASK_READ__')) {
    const res = await askClient('session/request_permission', {
      sessionId,
      toolCall: {
        toolCallId: 'read-1',
        title: 'Read README.md',
        kind: 'read',
        locations: [{ path: 'README.md' }],
      },
      options: [
        { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'reject_once', name: 'Deny', kind: 'reject_once' },
      ],
    })
    decisionLabel = res?.result?.outcome?.optionId ?? res?.result?.outcome?.outcome ?? 'none'
  } else if (text.includes('__ASK_EDIT__')) {
    const targetPath = text.includes('__OUTSIDE__') ? '../outside.txt' : 'src/app.ts'
    const res = await askClient('session/request_permission', {
      sessionId,
      toolCall: {
        toolCallId: 'edit-1',
        title: `Edit ${targetPath}`,
        kind: 'edit',
        locations: [{ path: targetPath }],
      },
      options: [
        { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'reject_once', name: 'Deny', kind: 'reject_once' },
      ],
    })
    decisionLabel = res?.result?.outcome?.optionId ?? res?.result?.outcome?.outcome ?? 'none'
  } else if (text.includes('__ASK_EXEC__')) {
    const res = await askClient('session/request_permission', {
      sessionId,
      toolCall: {
        toolCallId: 'exec-1',
        title: 'Run npm test',
        kind: 'execute',
        rawInput: { CommandLine: 'npm test' },
      },
      options: [
        {
          optionId: 'allow_once',
          name: 'Allow once',
          kind: 'allow_once',
          _meta: { 'agy.security.warning': { message: 'Runs a shell command' } },
        },
        { optionId: 'reject_once', name: 'Deny', kind: 'reject_once' },
      ],
    })
    decisionLabel = res?.result?.outcome?.optionId ?? res?.result?.outcome?.outcome ?? 'none'
  } else if (text.includes('__ASK_QUESTION__')) {
    const res = await askClient('session/request_permission', {
      sessionId,
      toolCall: {
        toolCallId: 'interaction_pick_1',
        title: 'Choose target format',
        kind: 'other',
      },
      options: [
        { optionId: 'opt_json', name: 'JSON', kind: 'allow_once' },
        { optionId: 'opt_yaml', name: 'YAML', kind: 'allow_once' },
      ],
    })
    decisionLabel = res?.result?.outcome?.optionId ?? res?.result?.outcome?.outcome ?? 'none'
  }

  sendNotification('session/update', {
    sessionId,
    update: {
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-1',
      title: 'Inspect workspace',
      kind: 'read',
      status: 'in_progress',
      rawInput: { path: 'README.md' },
      locations: [{ path: 'README.md' }],
    },
  })
  sendNotification('session/update', {
    sessionId,
    update: {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc-1',
      title: 'Inspect workspace',
      kind: 'read',
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: 'README lines: 42' } }],
    },
  })
  sendNotification('session/update', {
    sessionId,
    update: {
      sessionUpdate: 'agent_message_chunk',
      content: {
        type: 'text',
        text: `agy[${currentModel}/${currentThought}/${decisionLabel}]: ${text}`,
      },
    },
  })
  send({
    jsonrpc: '2.0',
    id: request.id,
    result: {
      stopReason: 'end_turn',
      usage: { inputTokens: 120, outputTokens: 45, thoughtTokens: 15, totalTokens: 165 },
    },
  })
}

createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim() || mode === 'hang') return
  const message = JSON.parse(line)

  // Reply to an agent->client request such as `session/request_permission`.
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
      reply({
        result: {
          protocolVersion: 1,
          agentCapabilities: { promptCapabilities: { image: true, audio: true, embeddedContext: true } },
          agentInfo: { name: 'Fake Antigravity ACP Server', version: '9.9.9' },
          authMethods: [{ id: 'oauth-personal', name: 'Google' }],
        },
      })
      break
    case 'session/new':
      if (existsSync(tokenFile)) {
        reply({ result: { sessionId: 'fake-session', configOptions: buildConfigOptions() } })
      } else {
        reply({ error: { code: -32000, message: 'Authentication required' } })
      }
      break
    case 'session/set_config_option': {
      const configId = message.params?.configId
      const value = String(message.params?.value ?? '')
      if (configId === 'model') currentModel = value
      if (configId === 'thought_level') currentThought = value
      reply({ result: { configOptions: buildConfigOptions() } })
      break
    }
    case 'session/prompt':
      void handlePrompt(message)
      break
    case 'session/close':
      reply({ result: {} })
      break
    default:
      reply({ error: { code: -32601, message: `Unknown method ${message.method}` } })
  }
})
