import {
  createAntigravityProvider,
  type AntigravityProvider,
  type AntigravityProviderOptions,
} from './providers/antigravity.ts'
import { createClaudeProvider, type ClaudeProvider, type ClaudeProviderOptions } from './providers/claude.ts'
import { createCodexProvider, type CodexProvider, type CodexProviderOptions } from './providers/codex.ts'
import { createKiroProvider, type KiroProvider, type KiroProviderOptions } from './providers/kiro.ts'
import {
  isPermissionMode,
  PERMISSION_MODES,
  type PermissionMode,
  type ProviderId,
  type ProviderStatus,
  type SessionSummary,
  type TurnResult,
} from './types.ts'

export const BRIDGE_VERSION = '0.3.6'

export interface AgentBridgeOptions {
  antigravity?: AntigravityProviderOptions
  kiro?: KiroProviderOptions
  claude?: ClaudeProviderOptions
  codex?: CodexProviderOptions
  clientInfo?: { name: string; version: string }
}

export interface AgentBridge {
  readonly antigravity: AntigravityProvider
  readonly kiro: KiroProvider
  readonly claude: ClaudeProvider
  readonly codex: CodexProvider
  closeAll(): Promise<void>
  /** Closes idle sessions immediately while letting in-flight turns finish cleanly before closing. */
  drainAll(): Promise<void>
}

export function createAgentBridge(options: AgentBridgeOptions = {}): AgentBridge {
  const clientInfo = options.clientInfo ?? { name: 'claude-mods-agent-bridge', version: BRIDGE_VERSION }
  const antigravity = createAntigravityProvider({ clientInfo, ...options.antigravity })
  const kiro = createKiroProvider({ clientInfo, ...options.kiro })
  const claude = createClaudeProvider(options.claude)
  const codex = createCodexProvider({ clientInfo, ...options.codex })
  return {
    antigravity,
    kiro,
    claude,
    codex,
    async closeAll() {
      await Promise.all([antigravity.closeAll(), kiro.closeAll(), claude.closeAll(), codex.closeAll()])
    },
    async drainAll() {
      await Promise.all([antigravity.drainAll(), kiro.drainAll(), claude.drainAll(), codex.drainAll()])
    },
  }
}

export type ParsedBridgeCommand =
  | { action: 'help' }
  | { action: 'status' }
  | { action: 'models' }
  | { action: 'sessions' }
  | { action: 'close'; sessionId?: string }
  | {
      action: 'run'
      prompt: string
      model?: string
      effort?: string
      agent?: string
      permissionMode?: PermissionMode
      sessionId?: string
      freshSession: boolean
    }
  | { action: 'error'; message: string }

function splitArgs(raw: string): string[] {
  const tokens: string[] = []
  let current = ''
  let quote: '"' | "'" | undefined
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]
    if (ch === undefined) break
    if (quote) {
      if (ch === quote) quote = undefined
      else current += ch
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current)
        current = ''
      }
      continue
    }
    current += ch
  }
  if (current) tokens.push(current)
  return tokens
}

/**
 * Parses slash-command arguments shared across OpenCode and Pi:
 * `/agy status | models | sessions | close [id] | [--model M] [--effort E] [--agent A] [--mode MODE] [--new | --session ID] <prompt>`
 */
export function parseBridgeCommand(raw: string): ParsedBridgeCommand {
  const trimmed = raw.trim()
  if (!trimmed) return { action: 'help' }

  const tokens = splitArgs(trimmed)
  const first = tokens[0]?.toLowerCase()
  if (first === 'help' || first === '--help' || first === '-h') return { action: 'help' }
  if (first === 'status' || first === '--status') return { action: 'status' }
  if (first === 'models' || first === '--models') return { action: 'models' }
  if (first === 'sessions' || first === '--sessions') return { action: 'sessions' }
  if (first === 'close' || first === '--close') {
    const id = tokens[1]
    return { action: 'close', ...(id ? { sessionId: id } : {}) }
  }

  let model: string | undefined
  let effort: string | undefined
  let agent: string | undefined
  let permissionMode: PermissionMode | undefined
  let sessionId: string | undefined
  let freshSession = false
  const promptParts: string[] = []

  const takeValue = (index: number, flag: string): { value: string; next: number } | { error: string } => {
    const value = tokens[index + 1]
    if (!value) return { error: `Missing value after ${flag}.` }
    return { value, next: index + 1 }
  }

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]
    if (token === undefined) break
    if (promptParts.length === 0 && token === '--') {
      promptParts.push(...tokens.slice(i + 1))
      break
    }
    if (promptParts.length === 0 && token.startsWith('-')) {
      if (token === '--new' || token === '-n') {
        freshSession = true
        continue
      }
      if (token === '--model' || token === '-m') {
        const taken = takeValue(i, token)
        if ('error' in taken) return { action: 'error', message: taken.error }
        model = taken.value
        i = taken.next
        continue
      }
      if (token === '--effort' || token === '-e') {
        const taken = takeValue(i, token)
        if ('error' in taken) return { action: 'error', message: taken.error }
        effort = taken.value
        i = taken.next
        continue
      }
      if (token === '--agent' || token === '-a') {
        const taken = takeValue(i, token)
        if ('error' in taken) return { action: 'error', message: taken.error }
        agent = taken.value
        i = taken.next
        continue
      }
      if (token === '--mode') {
        const taken = takeValue(i, token)
        if ('error' in taken) return { action: 'error', message: taken.error }
        if (!isPermissionMode(taken.value)) {
          return {
            action: 'error',
            message: `Unknown permission mode "${taken.value}". Expected one of: ${PERMISSION_MODES.join(', ')}.`,
          }
        }
        permissionMode = taken.value
        i = taken.next
        continue
      }
      if (token === '--session' || token === '-s') {
        const taken = takeValue(i, token)
        if ('error' in taken) return { action: 'error', message: taken.error }
        sessionId = taken.value
        i = taken.next
        continue
      }
      return { action: 'error', message: `Unknown option "${token}".` }
    }
    promptParts.push(token)
  }

  const prompt = promptParts.join(' ').trim()
  if (!prompt) return { action: 'error', message: 'Provide a task prompt after any flags.' }
  return {
    action: 'run',
    prompt,
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(agent ? { agent } : {}),
    ...(permissionMode ? { permissionMode } : {}),
    ...(sessionId ? { sessionId } : {}),
    freshSession,
  }
}

export function formatCommandHelp(provider: ProviderId): string {
  const cmd =
    provider === 'antigravity' ? '/agy' : provider === 'kiro' ? '/kiro' : provider === 'claude' ? '/claude' : '/codex'
  const loginCmd =
    provider === 'antigravity'
      ? '/agy-login'
      : provider === 'kiro'
        ? '/kiro-login'
        : provider === 'claude'
          ? '/claude-login'
          : '/codex-login'
  const extraFlags = provider === 'kiro' || provider === 'claude' ? ' [--agent <name>]' : ''
  return [
    `Usage: ${cmd} [options] <prompt>`,
    `  ${cmd} status                  Check CLI, sign-in, and available models`,
    `  ${cmd} models                  List models${provider === 'kiro' || provider === 'claude' ? ' and agents' : ''}`,
    `  ${cmd} sessions                List active sessions`,
    `  ${cmd} close [sessionId]       Close one or all active sessions`,
    `  ${loginCmd}              Sign in through the vendor CLI`,
    `Options: --model <id> --effort <level>${extraFlags} --mode <host|read-only|supervised|auto-edits|full-access> --session <id> --new`,
  ].join('\n')
}

export function formatStatus(status: ProviderStatus): string {
  const label =
    status.provider === 'antigravity'
      ? 'Google Antigravity (agy acp)'
      : status.provider === 'kiro'
        ? 'Kiro (kiro-cli acp v3)'
        : status.provider === 'claude'
          ? 'Claude Code (claude stream-json)'
          : 'Codex CLI (codex app-server)'
  const lines = [
    `${label}: ${status.installed ? `installed${status.version ? ` (${status.version})` : ''}` : 'not installed'}`,
    `Signed in: ${status.signedIn ? `yes${status.account ? ` (${status.account})` : ''}` : 'no'}`,
  ]
  if (status.profileDir) lines.push(`Isolated profile: ${status.profileDir}`)
  if (status.defaultModel) lines.push(`Default model: ${status.defaultModel}`)
  if (status.models && status.models.length > 0) lines.push(`Models available: ${status.models.length}`)
  if (status.agents && status.agents.length > 0) {
    lines.push(`Agents: ${status.agents.map((agent) => agent.id).join(', ')}`)
  }
  if (status.issue) lines.push(`Issue: ${status.issue}`)
  return lines.join('\n')
}

export function formatModels(status: ProviderStatus): string {
  if (!status.installed) return status.issue ?? `${status.provider} CLI is not installed.`
  if (!status.signedIn) {
    const loginCmd =
      status.provider === 'antigravity'
        ? '/agy-login'
        : status.provider === 'kiro'
          ? '/kiro-login'
          : status.provider === 'claude'
            ? '/claude-login'
            : '/codex-login'
    return `${status.issue ?? 'Not signed in.'} Run ${loginCmd} first.`
  }
  const lines: string[] = []
  const models = status.models ?? []
  if (models.length === 0) {
    lines.push('No models were reported by the CLI.')
  } else {
    lines.push('Models:')
    for (const model of models) {
      const tag = model.isDefault ? ' (default)' : ''
      const effort = model.effortLevels && model.effortLevels.length > 0 ? ` [effort: ${model.effortLevels.join('/')}]` : ''
      lines.push(`- ${model.id}${model.name !== model.id ? ` — ${model.name}` : ''}${tag}${effort}`)
    }
  }
  if (status.agents && status.agents.length > 0) {
    lines.push('')
    lines.push('Agents:')
    for (const agent of status.agents) {
      const tag = agent.isDefault ? ' (default)' : ''
      lines.push(`- ${agent.id}${agent.name !== agent.id ? ` — ${agent.name}` : ''}${tag}`)
    }
  }
  return lines.join('\n')
}

export function formatSessions(provider: ProviderId, sessions: readonly SessionSummary[]): string {
  if (sessions.length === 0) return `No active ${provider} ACP sessions.`
  const lines = [`Active ${provider} ACP sessions:`]
  for (const session of sessions) {
    const details = [
      session.model ? `model=${session.model}` : undefined,
      session.agent ? `agent=${session.agent}` : undefined,
      session.effort ? `effort=${session.effort}` : undefined,
      `mode=${session.permissionMode}`,
      `turns=${session.turns}`,
    ].filter(Boolean)
    lines.push(`- ${session.sessionId} (${details.join(', ')}) [${session.cwd}]`)
  }
  return lines.join('\n')
}

export function formatTurnResult(result: TurnResult): string {
  const header = [
    result.provider === 'antigravity'
      ? 'Antigravity'
      : result.provider === 'kiro'
        ? 'Kiro'
        : result.provider === 'claude'
          ? 'Claude Code'
          : 'Codex',
    result.sessionId,
    result.model,
    result.agent,
    result.effort ? `effort:${result.effort}` : undefined,
    result.permissionMode,
  ]
    .filter(Boolean)
    .join(' · ')
  const sections: string[] = [`[${header}]`]
  if (result.toolCalls.length > 0) {
    sections.push(
      `Tools (${result.toolCalls.length}): ${result.toolCalls
        .map((call) => `${call.title}${call.status ? ` (${call.status})` : ''}`)
        .join(', ')}`,
    )
  }
  sections.push(result.text || `(No assistant text returned; stopReason=${result.stopReason})`)
  return sections.join('\n\n')
}
