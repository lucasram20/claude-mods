import type { Register } from 'claude-code'

interface ModelOption {
  id: string
  name?: string
  description?: string
  isDefault?: boolean
  effortLevels?: string[]
  defaultEffort?: string
  contextWindow?: number
  maxOutputTokens?: number
  input?: ('text' | 'image')[]
}

interface AgentOption {
  id: string
  name?: string
  description?: string
}

interface ProviderStatus {
  installed: boolean
  signedIn: boolean
  version?: string
  account?: string
  profileDir?: string
  issue?: string
  models?: ModelOption[]
  defaultModel?: string
  agents?: AgentOption[]
}

interface SessionSummary {
  sessionId: string
  model?: string
  effort?: string
  agent?: string
  turns: number
  cwd?: string
}

interface TurnResult {
  sessionId?: string
  model?: string
  effort?: string
  text?: string
  thoughts?: string
  stopReason?: string
  toolCalls?: { name?: string; title?: string; status?: string }[]
  deniedPermissionPrompts?: { title: string; kind: string; detail?: string }[]
}

const clean = (s: string): string => s.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '')

const displayOnly = (text: string) => ({ text: clean(text), isTextDisplayOnly: true as const })

function formatContext(tokens: number | undefined): string {
  if (!tokens || tokens <= 0) return '—'
  if (tokens === 1_048_576 || (tokens >= 1_000_000 && tokens % 1_000_000 === 0)) {
    return `${tokens === 1_048_576 ? 1 : tokens / 1_000_000}M`
  }
  if (tokens % 1_024 === 0 && tokens >= 1_024) return `${tokens / 1_024}K`
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}K`
  return String(tokens)
}

function formatEffortRange(levels: string[] | undefined): string {
  if (!levels || levels.length === 0) return 'None listed'
  // Print every supported tier so gaps (e.g. Claude 4.6 lacking xhigh) are never hidden behind a range.
  return levels.join(', ')
}

function formatModelTable(models: ModelOption[] | undefined): string {
  if (!models || models.length === 0) return '_No models reported._'
  const showMaxOut = models.some((m) => Boolean(m.maxOutputTokens))
  const showVision = models.some((m) => m.input?.includes('image'))
  const groups = new Map<
    string,
    { models: string[]; efforts: string; def: string; ctx: string; maxOut: string; vision: string }
  >()
  for (const m of models) {
    const efforts = formatEffortRange(m.effortLevels)
    const def = m.defaultEffort ?? (m.effortLevels?.length ? m.effortLevels[0]! : 'None listed')
    const ctx = formatContext(m.contextWindow)
    const maxOut = formatContext(m.maxOutputTokens)
    const vision = m.input?.includes('image') ? 'yes' : 'no'
    const key = `${efforts}|${def}|${ctx}|${maxOut}|${vision}`
    const label = m.isDefault ? `\`${m.id}\` (default)` : `\`${m.id}\``
    const existing = groups.get(key)
    if (existing) existing.models.push(label)
    else groups.set(key, { models: [label], efforts, def, ctx, maxOut, vision })
  }
  const headers = ['Models', 'Effort levels', 'Default effort', 'Context']
  if (showMaxOut) headers.push('Max out')
  if (showVision) headers.push('Vision')
  const rows = [
    `| ${headers.join(' | ')} |`,
    `| ${headers.map(() => '---').join(' | ')} |`,
  ]
  for (const g of groups.values()) {
    const cells = [g.models.join(', '), g.efforts, g.def, g.ctx]
    if (showMaxOut) cells.push(g.maxOut)
    if (showVision) cells.push(g.vision)
    rows.push(`| ${cells.join(' | ')} |`)
  }
  return rows.join('\n')
}

function formatStatus(label: string, status: ProviderStatus): string {
  if (!status.installed) {
    return `**${label}**: not installed.\n\n${status.issue ?? ''}`.trim()
  }
  if (!status.signedIn) {
    const where = status.profileDir ? ` (isolated profile: \`${status.profileDir}\`)` : ''
    return `**${label}**: installed${status.version ? ` (v${status.version})` : ''}, signed out${where}.${status.issue ? `\n\n${status.issue}` : ''}`
  }
  const parts = [
    `**${label}**: signed in${status.account ? ` (\`${status.account}\`)` : ''}${status.version ? ` · v${status.version}` : ''}`,
  ]
  if (status.profileDir) parts.push(`Profile: \`${status.profileDir}\` (isolated from main terminal \`agy\`)`)
  if (status.agents && status.agents.length > 0) {
    parts.push(`Agents: ${status.agents.map((a) => `\`${a.id}\``).join(', ')}`)
  }
  parts.push(`Models (${status.models?.length ?? 0}):\n\n${formatModelTable(status.models)}`)
  return parts.join('\n\n')
}

function formatSessions(label: string, sessions: SessionSummary[]): string {
  if (sessions.length === 0) return `${label}: no active warm sessions.`
  const lines = [`**${label} active sessions (${sessions.length}):**`]
  for (const s of sessions) {
    const meta = [s.model, s.effort, s.agent, `${s.turns} turn${s.turns === 1 ? '' : 's'}`].filter(Boolean).join(' · ')
    lines.push(`- \`${s.sessionId}\` (${meta})`)
  }
  return lines.join('\n')
}

function parseRunArgs(raw: string): {
  prompt: string
  model?: string
  effort?: string
  agent?: string
  sessionId?: string
  permissionMode?: string
} {
  const tokens = raw.match(/(?:[^\s"]+|"[^"]*")+/g) ?? []
  const promptParts: string[] = []
  let model: string | undefined
  let effort: string | undefined
  let agent: string | undefined
  let sessionId: string | undefined
  let permissionMode: string | undefined
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!
    const next = () => tokens[++i]?.replace(/^"|"$/g, '')
    if (tok === '--model' && i + 1 < tokens.length) model = next()
    else if (tok === '--effort' && i + 1 < tokens.length) effort = next()
    else if (tok === '--agent' && i + 1 < tokens.length) agent = next()
    else if (tok === '--session' && i + 1 < tokens.length) sessionId = next()
    else if (tok === '--mode' && i + 1 < tokens.length) permissionMode = next()
    else promptParts.push(tok.replace(/^"|"$/g, ''))
  }
  return {
    prompt: promptParts.join(' ').trim(),
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(agent ? { agent } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(permissionMode ? { permissionMode } : {}),
  }
}

function formatTurn(label: string, result: TurnResult): string {
  const parts: string[] = []
  const meta = [result.model, result.effort, result.sessionId ? `session: ${result.sessionId}` : undefined]
    .filter(Boolean)
    .join(' · ')
  parts.push(`**${label}**${meta ? ` (${meta})` : ''}`)
  if (result.text?.trim()) parts.push(result.text.trim())
  if (result.toolCalls && result.toolCalls.length > 0) {
    parts.push(`Tools: ${result.toolCalls.map((t) => t.name || t.title || 'tool').join(', ')}`)
  }
  if (result.deniedPermissionPrompts && result.deniedPermissionPrompts.length > 0) {
    parts.push(
      `Blocked permission prompts (headless MCP):\n${result.deniedPermissionPrompts.map((p) => `- ${p.title} (${p.kind})`).join('\n')}`,
    )
  }
  return parts.join('\n\n')
}

function extractJson<T>(res: { content?: { type?: string; text?: string }[]; isError?: boolean }): T {
  const text = (res.content ?? [])
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text!)
    .join('\n')
    .trim()
  if (res.isError) throw new Error(text || 'Agent Bridge MCP tool failed.')
  if (!text) return {} as T
  return JSON.parse(text) as T
}

const COMMANDS = [
  {
    name: 'agy-login',
    description: 'Sign in to Google Antigravity CLI (isolated profile, zero Claude tokens)',
    argumentHint: '[auth-code]',
  },
  {
    name: 'agy-logout',
    description: 'Disconnect isolated Google Antigravity ACP profile (zero Claude tokens)',
  },
  {
    name: 'agy',
    description: 'Check Antigravity status/models, manage sessions, or run a prompt via agy acp (zero Claude tokens)',
    argumentHint: '[status | sessions | close [id] | [--model M --effort E] <prompt>]',
  },
  {
    name: 'kiro-login',
    description: 'Check installed Kiro CLI login or start device-flow sign-in (zero Claude tokens)',
  },
  {
    name: 'kiro-logout',
    description: 'Sign out of installed kiro-cli account (zero Claude tokens)',
  },
  {
    name: 'kiro',
    description: 'Check Kiro status/models, manage sessions, or run a prompt via kiro-cli acp v3 (zero Claude tokens)',
    argumentHint: '[status | sessions | close [id] | [--model M --effort E --agent A] <prompt>]',
  },
  {
    name: 'codex-login',
    description: 'Check installed Codex CLI (codex-shim / OpenAI) or start sign-in (zero Claude tokens)',
  },
  {
    name: 'codex-logout',
    description: 'Sign out of installed codex account (zero Claude tokens)',
  },
  {
    name: 'codex',
    description: 'Check Codex status/models, manage sessions, or run a prompt via codex app-server (zero Claude tokens)',
    argumentHint: '[status | sessions | close [id] | [--model M --effort E] <prompt>]',
  },
  {
    name: 'agent-bridge',
    description: 'Open Agent Bridge status & actions for Antigravity, Kiro & Codex (zero Claude tokens)',
  },
] as const

function mapClaudeHostPermissionMode(rawMode: unknown): string {
  const mode = typeof rawMode === 'string' ? rawMode.trim().toLowerCase() : ''
  if (mode === 'plan') return 'read-only'
  if (mode === 'acceptedits' || mode === 'accept-edits') return 'auto-edits'
  return 'host'
}

async function callMcp<T>(
  $: any,
  tool: string,
  args: Record<string, unknown> = {},
): Promise<T> {
  const conn = await $.mcp.connect('agent-bridge')
  if (!conn || !conn.isConnected) {
    throw new Error(
      `Agent Bridge MCP server is not connected${conn?.reason ? ` (${conn.reason})` : ''}. Check /mcp.`,
    )
  }
  const result = await $.mcp.call(conn.server, tool, args)
  return extractJson<T>(result)
}

async function runAgyLogin($: any, argCode = ''): Promise<string> {
  const codeFromArg = argCode.trim()
  if (codeFromArg) {
    const submitted = await callMcp<{ ok: boolean; error?: string }>($, 'agy_login_submit', { code: codeFromArg })
    if (!submitted.ok) return `Antigravity sign-in failed: ${submitted.error ?? 'authorization code rejected.'}`
    const refreshed = await callMcp<ProviderStatus>($, 'agy_status')
    return `Signed in to Google Antigravity (isolated profile).\n\n${formatStatus('Antigravity (ACP Isolated)', refreshed)}`
  }

  const status = await callMcp<ProviderStatus>($, 'agy_status')
  if (!status.installed) return formatStatus('Antigravity (ACP Isolated)', status)
  if (status.signedIn) return formatStatus('Antigravity (ACP Isolated)', status)

  const started = await callMcp<{ url: string }>($, 'agy_login_start')
  let answer = 'Cancel'
  try {
    answer = await $.ui.ask(
      `Open this link to sign in with Google (isolated profile, separate from your main agy login), then choose Other and paste the authorization code:\n\n${started.url}`,
      { header: 'Antigravity', options: ['Cancel'] },
    )
  } catch {
    return `Antigravity sign-in cancelled. Open ${started.url} and re-run /agy-login <code> to finish.`
  }
  const code = answer.trim()
  if (!code || code === 'Cancel' || code === 'Yes' || code === 'No') {
    return 'Antigravity sign-in cancelled.'
  }
  const submitted = await callMcp<{ ok: boolean; error?: string }>($, 'agy_login_submit', { code })
  if (!submitted.ok) {
    return `Antigravity sign-in failed: ${submitted.error ?? 'authorization code rejected.'}\n\nCodes work once — run /agy-login to try again.`
  }
  const refreshed = await callMcp<ProviderStatus>($, 'agy_status')
  return `Signed in to Google Antigravity (isolated profile).\n\n${formatStatus('Antigravity (ACP Isolated)', refreshed)}`
}

async function runAgyLogout($: any): Promise<string> {
  let choice = 'Cancel'
  try {
    choice = await $.ui.ask(
      'Disconnect the isolated Google Antigravity ACP profile? Your main terminal `agy` login is not affected.',
      { header: 'Antigravity', options: ['Disconnect', 'Cancel'] },
    )
  } catch {
    return 'Antigravity disconnect cancelled.'
  }
  if (choice !== 'Disconnect') return 'Antigravity disconnect cancelled.'
  const out = await callMcp<{ ok: boolean; error?: string }>($, 'agy_logout')
  return out.ok
    ? 'Disconnected isolated Google Antigravity ACP profile.'
    : `Could not disconnect Antigravity: ${out.error ?? 'unknown error'}`
}

async function runKiroLogin($: any): Promise<string> {
  const status = await callMcp<ProviderStatus>($, 'kiro_status')
  if (!status.installed) return formatStatus('Kiro (ACP v3)', status)
  if (status.signedIn) return formatStatus('Kiro (ACP v3)', status)

  const started = await callMcp<{ url?: string; userCode?: string; instructions?: string }>($, 'kiro_login_start')
  const details = [
    started.url ? `Verification URL: ${started.url}` : undefined,
    started.userCode ? `Device code: ${started.userCode}` : undefined,
    started.instructions,
  ]
    .filter(Boolean)
    .join('\n')

  let choice = 'Cancel'
  try {
    choice = await $.ui.ask(
      `Complete Kiro sign-in in your browser, then select Authorized:\n\n${details}`,
      { header: 'Kiro CLI', options: ['Authorized', 'Cancel'] },
    )
  } catch {
    return `Kiro device login started.\n\n${details}\n\nRe-run /kiro-login after authorizing.`
  }
  if (choice !== 'Authorized') return 'Kiro sign-in cancelled.'
  const refreshed = await callMcp<ProviderStatus>($, 'kiro_status')
  return formatStatus('Kiro (ACP v3)', refreshed)
}

async function runKiroLogout($: any): Promise<string> {
  let choice = 'Cancel'
  try {
    choice = await $.ui.ask(
      'Sign out of `kiro-cli`? Agent Bridge reuses your installed `kiro-cli` login, so this signs out that account too.',
      { header: 'Kiro CLI', options: ['Disconnect', 'Cancel'] },
    )
  } catch {
    return 'Kiro disconnect cancelled.'
  }
  if (choice !== 'Disconnect') return 'Kiro disconnect cancelled.'
  const out = await callMcp<{ ok: boolean; error?: string }>($, 'kiro_logout')
  return out.ok
    ? 'Signed out of `kiro-cli`.'
    : `Could not sign out of Kiro: ${out.error ?? 'unknown error'}`
}

async function runCodexLogin($: any): Promise<string> {
  const status = await callMcp<ProviderStatus>($, 'codex_status')
  if (!status.installed) return formatStatus('Codex (App Server)', status)
  if (status.signedIn) return formatStatus('Codex (App Server)', status)

  const started = await callMcp<{ url?: string; userCode?: string; instructions?: string }>($, 'codex_login_start')
  const details = [
    started.url ? `Sign-in URL: ${started.url}` : undefined,
    started.userCode ? `Device code: ${started.userCode}` : undefined,
    started.instructions,
  ]
    .filter(Boolean)
    .join('\n')

  let choice = 'Cancel'
  try {
    choice = await $.ui.ask(`Complete Codex sign-in in your browser, then select Authorized:\n\n${details}`, {
      header: 'Codex CLI',
      options: ['Authorized', 'Cancel'],
    })
  } catch {
    return `Codex login started.\n\n${details}\n\nRe-run /codex-login after authorizing.`
  }
  if (choice !== 'Authorized') return 'Codex sign-in cancelled.'
  const refreshed = await callMcp<ProviderStatus>($, 'codex_status')
  return formatStatus('Codex (App Server)', refreshed)
}

async function runCodexLogout($: any): Promise<string> {
  let choice = 'Cancel'
  try {
    choice = await $.ui.ask('Sign out of `codex` on this machine (`codex logout`)?', {
      header: 'Codex CLI',
      options: ['Disconnect', 'Cancel'],
    })
  } catch {
    return 'Codex disconnect cancelled.'
  }
  if (choice !== 'Disconnect') return 'Codex disconnect cancelled.'
  const out = await callMcp<{ ok: boolean; error?: string }>($, 'codex_logout')
  return out.ok ? 'Signed out of `codex`.' : `Could not sign out of Codex: ${out.error ?? 'unknown error'}`
}

async function runProviderCommand(
  $: any,
  provider: 'agy' | 'kiro' | 'codex',
  label: string,
  rawArgs: string,
  defaultPermissionMode = 'host',
): Promise<string> {
  const args = rawArgs.trim()
  if (!args || args === 'status') {
    const status = await callMcp<ProviderStatus>($, `${provider}_status`)
    return formatStatus(label, status)
  }
  if (args === 'sessions') {
    const data = await callMcp<{ sessions?: SessionSummary[] }>($, `${provider}_sessions`)
    return formatSessions(label, data.sessions ?? [])
  }
  if (args === 'close' || args.startsWith('close ')) {
    const id = args.slice('close'.length).trim()
    await callMcp($, `${provider}_close`, id ? { sessionId: id } : {})
    return id ? `Closed ${label} session \`${id}\`.` : `Closed all ${label} sessions.`
  }
  const parsed = parseRunArgs(args)
  if (!parsed.prompt) return `Usage: /${provider} [status | sessions | close [id] | [--model M --effort E] <prompt>]`
  const payload = parsed.permissionMode ? parsed : { ...parsed, permissionMode: defaultPermissionMode }
  const result = await callMcp<TurnResult>($, `${provider}_run`, payload)
  return formatTurn(label, result)
}

async function safe<T>(fn: () => Promise<T>): Promise<{ text: string; isTextDisplayOnly: true }> {
  try {
    return displayOnly(String(await fn()))
  } catch (error) {
    return displayOnly(`Agent Bridge error: ${error instanceof Error ? error.message : String(error)}`)
  }
}

export const register: Register = (on) => {
  let hostPermissionMode = 'host'

  on('session.start', async ($, e, next) => {
    const rawEvent = e as unknown as { permissionMode?: unknown; permission_mode?: unknown }
    hostPermissionMode = mapClaudeHostPermissionMode(rawEvent.permissionMode ?? rawEvent.permission_mode)
    for (const cmd of COMMANDS) {
      try {
        await $.command.register(cmd)
      } catch {
        // Leave already-registered names untouched so the remaining commands still load.
      }
    }
    return next(e)
  })

  on('command.run', { command: 'agy-login' }, ($, e) => safe(() => runAgyLogin($, e.args))).catch(() =>
    displayOnly('Agent Bridge error running /agy-login.'),
  )
  on('command.run', { command: 'agy-logout' }, ($) => safe(() => runAgyLogout($))).catch(() =>
    displayOnly('Agent Bridge error running /agy-logout.'),
  )
  on('command.run', { command: 'agy' }, ($, e) =>
    safe(() => runProviderCommand($, 'agy', 'Antigravity (ACP Isolated)', e.args, hostPermissionMode)),
  ).catch(() => displayOnly('Agent Bridge error running /agy.'))
  on('command.run', { command: 'kiro-login' }, ($) => safe(() => runKiroLogin($))).catch(() =>
    displayOnly('Agent Bridge error running /kiro-login.'),
  )
  on('command.run', { command: 'kiro-logout' }, ($) => safe(() => runKiroLogout($))).catch(() =>
    displayOnly('Agent Bridge error running /kiro-logout.'),
  )
  on('command.run', { command: 'kiro' }, ($, e) =>
    safe(() => runProviderCommand($, 'kiro', 'Kiro (ACP v3)', e.args, hostPermissionMode)),
  ).catch(() => displayOnly('Agent Bridge error running /kiro.'))
  on('command.run', { command: 'codex-login' }, ($) => safe(() => runCodexLogin($))).catch(() =>
    displayOnly('Agent Bridge error running /codex-login.'),
  )
  on('command.run', { command: 'codex-logout' }, ($) => safe(() => runCodexLogout($))).catch(() =>
    displayOnly('Agent Bridge error running /codex-logout.'),
  )
  on('command.run', { command: 'codex' }, ($, e) =>
    safe(() => runProviderCommand($, 'codex', 'Codex (App Server)', e.args, hostPermissionMode)),
  ).catch(() => displayOnly('Agent Bridge error running /codex.'))

  on('command.run', { command: 'agent-bridge' }, ($) =>
    safe(async () => {
      const [agy, kiro, codex] = await Promise.all([
        callMcp<ProviderStatus>($, 'agy_status'),
        callMcp<ProviderStatus>($, 'kiro_status'),
        callMcp<ProviderStatus>($, 'codex_status').catch(() => undefined),
      ])
      const sections = [
        formatStatus('Antigravity (ACP Isolated)', agy),
        formatStatus('Kiro (ACP v3)', kiro),
      ]
      if (codex?.installed) sections.push(formatStatus('Codex (App Server)', codex))
      const summary = sections.join('\n\n---\n\n')
      let action = 'Done'
      try {
        action = await $.ui.ask('Agent Bridge action (runs directly with zero Claude tokens):', {
          header: 'AgentBridge',
          options: [
            'Done',
            agy.signedIn ? 'Disconnect Antigravity' : 'Sign in Antigravity',
            kiro.signedIn ? 'Disconnect Kiro' : 'Sign in Kiro',
            ...(codex?.installed ? [codex.signedIn ? 'Disconnect Codex' : 'Sign in Codex'] : []),
            'Close all sessions',
          ],
        })
      } catch {
        return summary
      }
      if (action === 'Sign in Antigravity') return runAgyLogin($)
      if (action === 'Disconnect Antigravity') return runAgyLogout($)
      if (action === 'Sign in Kiro') return runKiroLogin($)
      if (action === 'Disconnect Kiro') return runKiroLogout($)
      if (action === 'Sign in Codex') return runCodexLogin($)
      if (action === 'Disconnect Codex') return runCodexLogout($)
      if (action === 'Close all sessions') {
        await Promise.all([
          callMcp($, 'agy_close'),
          callMcp($, 'kiro_close'),
          callMcp($, 'codex_close').catch(() => undefined),
        ])
        return 'Closed all warm Antigravity, Kiro, and Codex sessions.'
      }
      return summary
    }),
  ).catch(() => displayOnly('Agent Bridge error running /agent-bridge.'))
}
