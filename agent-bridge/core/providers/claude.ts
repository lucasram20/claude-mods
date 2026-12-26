import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { formatSeconds, readLines, terminateChild } from '../acp-client.ts'
import { evaluatePermissionPolicy, type RawPermissionRequest } from '../permissions.ts'
import type {
  AgentOption,
  ModelOption,
  PermissionMode,
  PermissionPrompt,
  PlanEntry,
  ProviderStatus,
  RecordedToolCall,
  SessionSummary,
  ToolCallDiff,
  TurnEvent,
  TurnRequest,
  TurnResult,
  TurnUsage,
} from '../types.ts'

const MAX_TOOL_OUTPUT_CHARS = 16_000
const MAX_STDERR_LINES = 40
const MAX_URL_LENGTH = 16_384
const ANSI_ESCAPE = /\u001b(?:\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\[[0-9;?]*[ -/]*[@-~])/gu
const SIGN_IN_HOSTS = /(?:^|\.)(?:claude\.ai|claude\.com|anthropic\.com)$/u

const DEFAULT_WAITS = {
  probe: 20_000,
  reply: 30_000,
  loginStart: 30_000,
  loginFinish: 300_000,
  prompt: 1_800_000,
  idle: 60 * 60_000,
}

export type ClaudeLoginMethod = 'claudeai' | 'console' | 'sso'

export interface ClaudeLoginOptions {
  method?: ClaudeLoginMethod
}

export interface ClaudeLoginFlow {
  url?: string
  instructions: string
  wait: Promise<{ ok: boolean; error?: string }>
}

export interface ClaudeProviderOptions {
  /** Override the `claude` binary (or `[node, script]` in tests). Default: `claude` from PATH. */
  command?: string | readonly string[]
  env?: NodeJS.ProcessEnv
  waits?: Partial<typeof DEFAULT_WAITS>
}

export interface ClaudeProvider {
  readonly id: 'claude'
  status(): Promise<ProviderStatus>
  loginStart(options?: ClaudeLoginOptions): Promise<ClaudeLoginFlow>
  loginSubmit(code: string): Promise<{ ok: boolean; error?: string }>
  logout(): Promise<{ ok: boolean; error?: string }>
  resetLogin(): Promise<void>
  runTurn(request: TurnRequest): Promise<TurnResult>
  listSessions(): SessionSummary[]
  closeSession(sessionId: string): Promise<boolean>
  closeAll(): Promise<void>
  drainAll(): Promise<void>
}

interface CliOutput {
  code: number | null
  stdout: string
  stderr: string
}

interface RawClaudeModel {
  value?: unknown
  resolvedModel?: unknown
  displayName?: unknown
  description?: unknown
  supportsEffort?: unknown
  supportedEffortLevels?: unknown
  contextWindow?: unknown
}

interface RawClaudeAgent {
  name?: unknown
  description?: unknown
}

interface ControlWaiter {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

interface ActiveTurn {
  text: string
  thoughts: string
  streamedText: boolean
  streamedThoughts: boolean
  toolCalls: Map<string, RecordedToolCall>
  usage?: TurnUsage
  permissionMode: PermissionMode
  delegateHostPermissions?: boolean
  onEvent?: (event: TurnEvent) => void
  onPermission?: TurnRequest['onPermission']
  touchActivity?: () => void
  resolve: (result: TurnResult) => void
  reject: (error: Error) => void
}

interface ClaudeSession {
  bridgeSessionId: string
  nativeSessionId?: string
  cwd: string
  child: ChildProcessWithoutNullStreams
  stderr: string[]
  closed: boolean
  pendingClose?: boolean
  reqSeq: number
  controlWaiters: Map<string, ControlWaiter>
  model?: string
  effort?: string
  agent?: string
  permissionMode: PermissionMode
  sessionApproved: boolean
  createdAt: number
  lastUsedAt: number
  turns: number
  activeTurn?: ActiveTurn
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function parseVersion(output: string): string | undefined {
  return /\b(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/.exec(output)?.[1]
}

function runCliCollect(
  program: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<CliOutput> {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    let stdout = ''
    let stderr = ''
    let done = false

    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk
    })

    const timer = setTimeout(() => {
      if (done) return
      done = true
      try {
        child.kill()
      } catch {
        // Ignore already-exited process.
      }
      reject(new Error(`${program} ${args[0] ?? ''} timed out after ${formatSeconds(timeoutMs)}`))
    }, timeoutMs)
    timer.unref()

    child.once('error', (error: NodeJS.ErrnoException) => {
      if (done) return
      done = true
      clearTimeout(timer)
      reject(error)
    })
    child.once('exit', (code) => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve({ code, stdout, stderr })
    })
  })
}

/** Extracts the first safe Claude sign-in URL from CLI output, matching T3 Code's `ClaudeAuth.ts`. */
export function extractClaudeSignInUrl(text: string): string | undefined {
  const cleaned = text.replace(ANSI_ESCAPE, '')
  for (const match of cleaned.matchAll(/https:\/\/\S+/gu)) {
    const candidate = match[0].replace(/[.,;:!?)>\]"']+$/u, '')
    if (candidate.length > MAX_URL_LENGTH || /\s/u.test(candidate)) continue
    try {
      const parsed = new URL(candidate)
      if (
        parsed.protocol === 'https:' &&
        !parsed.username &&
        !parsed.password &&
        SIGN_IN_HOSTS.test(parsed.hostname)
      ) {
        return candidate
      }
    } catch {
      // Ignore malformed tokens.
    }
  }
  return undefined
}

/** Parses `claude auth status` JSON output without touching saved credentials. */
export function parseClaudeAuthStatus(output: CliOutput): { signedIn: boolean; account?: string } {
  const combined = `${output.stdout}\n${output.stderr}`.trim()
  let parsed:
    | {
        loggedIn?: unknown
        authMethod?: unknown
        apiProvider?: unknown
        email?: unknown
      }
    | undefined
  try {
    parsed = JSON.parse(output.stdout.trim()) as typeof parsed
  } catch {
    const jsonMatch = /\{[\s\S]*\}/.exec(combined)?.[0]
    if (jsonMatch) {
      try {
        parsed = JSON.parse(jsonMatch) as typeof parsed
      } catch {
        parsed = undefined
      }
    }
  }
  if (!parsed || parsed.loggedIn !== true) {
    return { signedIn: false }
  }
  const email = typeof parsed.email === 'string' && parsed.email.trim() ? parsed.email.trim() : undefined
  const provider =
    typeof parsed.apiProvider === 'string' && parsed.apiProvider.trim() ? parsed.apiProvider.trim() : undefined
  const method =
    typeof parsed.authMethod === 'string' && parsed.authMethod.trim() ? parsed.authMethod.trim() : undefined
  const label = email ?? ([method, provider].filter(Boolean).join(' · ') || 'Claude account')
  return { signedIn: true, account: label }
}

/** Maps `initialize` control response `models[]` to shared `ModelOption[]`. */
export function parseClaudeInitializeModels(raw: unknown): { models: ModelOption[]; defaultModel?: string } {
  if (!Array.isArray(raw)) return { models: [] }
  const entries = raw as RawClaudeModel[]
  const defaultEntry = entries.find((entry) => entry.value === 'default')
  const defaultResolved =
    typeof defaultEntry?.resolvedModel === 'string' ? defaultEntry.resolvedModel.trim() : undefined

  const models: ModelOption[] = []
  const seen = new Set<string>()
  let defaultModel: string | undefined

  for (const entry of entries) {
    const value = typeof entry.value === 'string' ? entry.value.trim() : ''
    if (!value) continue
    // Avoid duplicating Opus/default when the resolved target is also listed as its own selectable model.
    if (
      value === 'default' &&
      defaultResolved &&
      entries.some((other) => other.value !== 'default' && other.resolvedModel === defaultResolved)
    ) {
      continue
    }
    if (seen.has(value)) continue
    seen.add(value)

    const resolved = typeof entry.resolvedModel === 'string' ? entry.resolvedModel.trim() : undefined
    const isDefault = Boolean(value === 'default' || (!defaultModel && defaultResolved && resolved === defaultResolved))
    if (isDefault) defaultModel = value

    const effortLevels = Array.isArray(entry.supportedEffortLevels)
      ? entry.supportedEffortLevels.filter((level): level is string => typeof level === 'string' && level.trim().length > 0)
      : []
    const desc = typeof entry.description === 'string' && entry.description.trim() ? entry.description.trim() : undefined
    const rawContext = finiteNumber(entry.contextWindow)
    const contextWindow = rawContext && rawContext > 0 ? rawContext : undefined

    models.push({
      id: value,
      name: typeof entry.displayName === 'string' && entry.displayName.trim() ? entry.displayName.trim() : value,
      ...(desc ? { description: desc } : {}),
      ...(isDefault ? { isDefault: true } : {}),
      ...(effortLevels.length > 0 ? { effortLevels, defaultEffort: effortLevels.includes('high') ? 'high' : effortLevels[0] } : {}),
      ...(contextWindow ? { contextWindow } : {}),
      input: ['text', 'image'] as const,
    })
  }

  return { models, ...(defaultModel ? { defaultModel } : {}) }
}

function parseClaudeAgents(raw: unknown): AgentOption[] {
  if (!Array.isArray(raw)) return []
  const agents: AgentOption[] = []
  for (const item of raw as RawClaudeAgent[]) {
    const id = typeof item.name === 'string' ? item.name.trim() : ''
    if (!id) continue
    const desc = typeof item.description === 'string' && item.description.trim() ? item.description.trim() : undefined
    agents.push({ id, name: id, ...(desc ? { description: desc } : {}) })
  }
  return agents
}

/** Maps our 4 permission modes onto Claude Code's native `--permission-mode` values. */
export function claudePermissionModeFor(mode: PermissionMode): 'plan' | 'manual' | 'acceptEdits' {
  if (mode === 'read-only') return 'plan'
  if (mode === 'auto-edits') return 'acceptEdits'
  // Keep `full-access` on `manual` so `AskUserQuestion` still reaches `can_use_tool` and prompts the user.
  return 'manual'
}

export function buildClaudeStreamArgs(options: {
  model?: string
  effort?: string
  agent?: string
  permissionMode: PermissionMode
  resumeSessionId?: string
}): string[] {
  const args = [
    '-p',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--verbose',
    '--include-partial-messages',
    '--permission-prompt-tool',
    'stdio',
    '--permission-mode',
    claudePermissionModeFor(options.permissionMode),
  ]
  if (options.resumeSessionId) args.push('--resume', options.resumeSessionId)
  if (options.model && options.model !== 'default') args.push('--model', options.model)
  if (options.effort) args.push('--effort', options.effort)
  if (options.agent) args.push('--agent', options.agent)
  return args
}

function classifyClaudeToolKind(toolName: string): string {
  const lower = toolName.toLowerCase()
  if (lower === 'bash' || lower === 'powershell') return 'execute'
  if (lower === 'read' || lower === 'webfetch') return lower === 'webfetch' ? 'fetch' : 'read'
  if (lower === 'glob' || lower === 'grep' || lower === 'websearch') return 'search'
  if (lower === 'edit' || lower === 'multiedit' || lower === 'write' || lower === 'notebookedit') return 'edit'
  return 'other'
}

function extractToolDiffs(toolName: string, input: Record<string, unknown> | undefined): ToolCallDiff[] | undefined {
  if (!input) return undefined
  const lower = toolName.toLowerCase()
  const path =
    typeof input.file_path === 'string'
      ? input.file_path
      : typeof input.path === 'string'
        ? input.path
        : undefined
  if (!path) return undefined
  if (lower === 'edit' && (typeof input.old_string === 'string' || typeof input.new_string === 'string')) {
    return [
      {
        path,
        ...(typeof input.old_string === 'string' ? { oldText: input.old_string } : {}),
        ...(typeof input.new_string === 'string' ? { newText: input.new_string } : {}),
      },
    ]
  }
  return undefined
}

function extractToolResultText(content: unknown): string {
  if (typeof content === 'string') return content.trim().slice(0, MAX_TOOL_OUTPUT_CHARS)
  if (Array.isArray(content)) {
    const parts: string[] = []
    for (const entry of content) {
      if (typeof entry === 'string' && entry.trim()) parts.push(entry.trim())
      const record = asRecord(entry)
      if (record && typeof record.text === 'string' && record.text.trim()) parts.push(record.text.trim())
    }
    return parts.join('\n').slice(0, MAX_TOOL_OUTPUT_CHARS)
  }
  return ''
}

function extractPlanEntries(input: Record<string, unknown> | undefined): PlanEntry[] {
  const todos = input?.todos
  if (!Array.isArray(todos)) return []
  const entries: PlanEntry[] = []
  for (const item of todos) {
    const record = asRecord(item)
    const content = typeof record?.content === 'string' ? record.content.trim() : ''
    if (!content) continue
    const status = typeof record?.status === 'string' && record.status.trim() ? record.status.trim() : 'pending'
    entries.push({ content, status })
  }
  return entries
}

function extractClaudeUsage(value: unknown): TurnUsage | undefined {
  const record = asRecord(value)
  if (!record) return undefined
  const inputTokens = finiteNumber(record.input_tokens) ?? finiteNumber(record.inputTokens)
  const outputTokens = finiteNumber(record.output_tokens) ?? finiteNumber(record.outputTokens)
  const cachedReadTokens = finiteNumber(record.cache_read_input_tokens) ?? finiteNumber(record.cachedReadTokens)
  const cachedWriteTokens = finiteNumber(record.cache_creation_input_tokens) ?? finiteNumber(record.cachedWriteTokens)
  const thoughtTokens = finiteNumber(record.thought_tokens) ?? finiteNumber(record.thoughtTokens)
  const totalBase =
    inputTokens !== undefined || outputTokens !== undefined || cachedReadTokens !== undefined || cachedWriteTokens !== undefined
      ? (inputTokens ?? 0) + (outputTokens ?? 0) + (cachedReadTokens ?? 0) + (cachedWriteTokens ?? 0)
      : undefined
  const totalTokens = finiteNumber(record.total_tokens) ?? finiteNumber(record.totalTokens) ?? totalBase
  if (
    inputTokens === undefined &&
    outputTokens === undefined &&
    cachedReadTokens === undefined &&
    cachedWriteTokens === undefined &&
    thoughtTokens === undefined &&
    totalTokens === undefined
  ) {
    return undefined
  }
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cachedReadTokens !== undefined ? { cachedReadTokens } : {}),
    ...(cachedWriteTokens !== undefined ? { cachedWriteTokens } : {}),
    ...(thoughtTokens !== undefined ? { thoughtTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
  }
}

export function createClaudeProvider(options: ClaudeProviderOptions = {}): ClaudeProvider {
  const waits = { ...DEFAULT_WAITS, ...options.waits }
  const env = options.env ?? process.env
  const [program = 'claude', ...prefix] =
    typeof options.command === 'string' ? [options.command] : (options.command ?? [])

  const sessions = new Map<string, ClaudeSession>()
  const timers = new Map<string, NodeJS.Timeout>()
  let sequence = 1
  let loginChild: ChildProcessWithoutNullStreams | undefined

  const missingError = () =>
    new Error(`\`${program}\` is not on PATH. Install Claude Code from https://code.claude.com/docs/en/setup, then try again.`)

  const clearIdleTimer = (id: string) => {
    const timer = timers.get(id)
    if (timer) {
      clearTimeout(timer)
      timers.delete(id)
    }
  }

  const writeLine = (session: ClaudeSession, payload: unknown) => {
    if (session.closed || session.child.stdin.destroyed) {
      throw new Error('Claude Code session process is closed.')
    }
    session.child.stdin.write(`${JSON.stringify(payload)}\n`)
  }

  const sendControl = (session: ClaudeSession, request: Record<string, unknown>, timeoutMs: number): Promise<unknown> =>
    new Promise((resolve, reject) => {
      if (session.closed) {
        reject(new Error('Claude Code session process is closed.'))
        return
      }
      const requestId = `ctrl-${session.reqSeq++}`
      const timer = setTimeout(() => {
        session.controlWaiters.delete(requestId)
        reject(new Error(`Claude Code ${String(request.subtype)} timed out after ${formatSeconds(timeoutMs)}`))
      }, timeoutMs)
      timer.unref()
      session.controlWaiters.set(requestId, { resolve, reject, timer })
      try {
        writeLine(session, { type: 'control_request', request_id: requestId, request })
      } catch (error) {
        clearTimeout(timer)
        session.controlWaiters.delete(requestId)
        reject(error as Error)
      }
    })

  const closeSession = async (bridgeSessionId: string): Promise<boolean> => {
    clearIdleTimer(bridgeSessionId)
    const session = sessions.get(bridgeSessionId)
    if (!session) return false
    sessions.delete(bridgeSessionId)
    session.closed = true
    for (const waiter of session.controlWaiters.values()) {
      clearTimeout(waiter.timer)
      waiter.reject(new Error('Claude Code session closed.'))
    }
    session.controlWaiters.clear()
    await terminateChild(session.child)
    return true
  }

  const touchIdleTimer = (bridgeSessionId: string) => {
    clearIdleTimer(bridgeSessionId)
    if (waits.idle <= 0) return
    const timer = setTimeout(() => {
      void closeSession(bridgeSessionId)
    }, waits.idle)
    timer.unref()
    timers.set(bridgeSessionId, timer)
  }

  const handlePermissionRequest = async (session: ClaudeSession, requestId: string, req: Record<string, unknown>) => {
    const toolName = typeof req.tool_name === 'string' && req.tool_name.trim() ? req.tool_name.trim() : 'Tool'
    const input = asRecord(req.input) ?? {}
    const kind = classifyClaudeToolKind(toolName)
    const isUserQuestion = toolName === 'AskUserQuestion'
    const command =
      typeof input.command === 'string'
        ? input.command
        : typeof input.CommandLine === 'string'
          ? input.CommandLine
          : undefined
    const filePath =
      typeof input.file_path === 'string'
        ? input.file_path
        : typeof input.path === 'string'
          ? input.path
          : undefined
    const locations = filePath ? [{ path: filePath }] : undefined

    const raw: RawPermissionRequest = {
      sessionId: session.bridgeSessionId,
      toolCall: {
        ...(typeof req.tool_use_id === 'string' ? { toolCallId: req.tool_use_id } : {}),
        title: typeof req.title === 'string' && req.title.trim() ? req.title.trim() : toolName,
        kind,
        ...(locations ? { locations } : {}),
        rawInput: input,
      },
      ...(command ? { subject: { type: 'command', command } } : {}),
    }

    const prompt: PermissionPrompt = {
      provider: 'claude',
      sessionId: session.bridgeSessionId,
      kind,
      title: isUserQuestion
        ? 'Claude Code question'
        : (typeof req.title === 'string' && req.title.trim()) ||
          (command ? `Run ${toolName}: ${command}` : filePath ? `${toolName}: ${filePath}` : `Allow ${toolName}`),
      ...(typeof req.description === 'string' && req.description.trim()
        ? { detail: req.description.trim() }
        : command
          ? { detail: command }
          : filePath
            ? { detail: filePath }
            : {}),
      ...(filePath ? { files: [filePath] } : {}),
      ...(command ? { command } : {}),
      isUserQuestion,
      isTurnReview: false,
      options: [
        { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'reject_once', name: 'Deny', kind: 'reject_once' },
      ],
    }

    const activeMode = session.activeTurn?.permissionMode ?? session.permissionMode
    let allowed = false
    const disposition = evaluatePermissionPolicy({
      mode: activeMode,
      cwd: session.cwd,
      prompt,
      raw,
      sessionApproved: session.sessionApproved,
      delegateHostPermissions: session.activeTurn?.delegateHostPermissions,
    })

    if (disposition === 'allow') {
      allowed = true
    } else if (disposition === 'deny') {
      allowed = false
    } else {
      const askHost = session.activeTurn?.onPermission
      if (!askHost) {
        allowed = false
      } else {
        try {
          const decision = await askHost(prompt)
          if (decision.outcome === 'selected' && decision.optionId === 'allow_once') {
            allowed = true
            if (decision.rememberForSession && !isUserQuestion) {
              session.sessionApproved = true
            }
          }
        } catch {
          allowed = false
        }
      }
    }

    const response = allowed
      ? { behavior: 'allow', updatedInput: input }
      : { behavior: 'deny', message: 'Permission denied by agent-bridge policy.' }
    try {
      writeLine(session, {
        type: 'control_response',
        response: { subtype: 'success', request_id: requestId, response },
      })
    } catch {
      // Child exited before receiving the reply.
    }
  }

  const handleStdoutMessage = (session: ClaudeSession, line: string) => {
    let msg: Record<string, unknown>
    try {
      msg = JSON.parse(line) as Record<string, unknown>
    } catch {
      return
    }

    if (typeof msg.session_id === 'string' && msg.session_id) {
      session.nativeSessionId = msg.session_id
    }

    if (msg.type === 'control_response') {
      const resp = asRecord(msg.response)
      const requestId = typeof resp?.request_id === 'string' ? resp.request_id : ''
      const waiter = session.controlWaiters.get(requestId)
      if (!waiter) return
      session.controlWaiters.delete(requestId)
      clearTimeout(waiter.timer)
      if (resp?.subtype === 'error') {
        waiter.reject(new Error(typeof resp.error === 'string' ? resp.error : 'Claude Code control request failed.'))
      } else {
        waiter.resolve(resp?.response)
      }
      return
    }

    if (msg.type === 'control_request') {
      session.activeTurn?.touchActivity?.()
      const requestId = typeof msg.request_id === 'string' ? msg.request_id : ''
      const req = asRecord(msg.request) ?? {}
      if (req.subtype === 'can_use_tool' && requestId) {
        void handlePermissionRequest(session, requestId, req)
      }
      return
    }

    const turn = session.activeTurn
    if (!turn) return
    turn.touchActivity?.()

    if (msg.type === 'stream_event') {
      const ev = asRecord(msg.event)
      if (ev?.type !== 'content_block_delta') return
      const delta = asRecord(ev.delta)
      if (delta?.type === 'text_delta' && typeof delta.text === 'string' && delta.text) {
        turn.streamedText = true
        turn.text += delta.text
        turn.onEvent?.({ type: 'text', text: delta.text })
      } else if (delta?.type === 'thinking_delta' && typeof delta.thinking === 'string' && delta.thinking) {
        turn.streamedThoughts = true
        turn.thoughts += delta.thinking
        turn.onEvent?.({ type: 'thought', text: delta.thinking })
      }
      return
    }

    if (msg.type === 'assistant') {
      const message = asRecord(msg.message)
      const content = message?.content
      if (!Array.isArray(content)) return
      for (const rawBlock of content) {
        const block = asRecord(rawBlock)
        if (!block) continue
        if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking && !turn.streamedThoughts) {
          turn.thoughts += block.thinking
          turn.onEvent?.({ type: 'thought', text: block.thinking })
        } else if (block.type === 'text' && typeof block.text === 'string' && block.text && !turn.streamedText) {
          turn.text += block.text
          turn.onEvent?.({ type: 'text', text: block.text })
        } else if (block.type === 'tool_use') {
          const id = typeof block.id === 'string' ? block.id : `claude-tc-${turn.toolCalls.size + 1}`
          const name = typeof block.name === 'string' && block.name.trim() ? block.name.trim() : 'Tool'
          const input = asRecord(block.input)
          if (name === 'TodoWrite') {
            const entries = extractPlanEntries(input)
            if (entries.length > 0) {
              turn.onEvent?.({ type: 'plan', entries })
            }
            continue
          }
          const kind = classifyClaudeToolKind(name)
          const filePath =
            typeof input?.file_path === 'string'
              ? input.file_path
              : typeof input?.path === 'string'
                ? input.path
                : undefined
          const locations = filePath ? [filePath] : undefined
          const diffs = extractToolDiffs(name, input)
          const recorded: RecordedToolCall = {
            id,
            name,
            title: name,
            kind,
            status: 'in_progress',
            ...(input ? { input } : {}),
            ...(locations ? { locations } : {}),
            ...(diffs ? { diffs } : {}),
          }
          turn.toolCalls.set(id, recorded)
          turn.onEvent?.({
            type: 'tool_call',
            toolCallId: id,
            name,
            title: name,
            kind,
            status: 'in_progress',
            ...(input ? { input } : {}),
            ...(locations ? { locations } : {}),
            ...(diffs ? { diffs } : {}),
          })
        }
      }
      // Reset per-message streaming flags after each completed assistant message block so subsequent tool-loop turns stream cleanly.
      turn.streamedText = false
      turn.streamedThoughts = false
      return
    }

    if (msg.type === 'user') {
      const message = asRecord(msg.message)
      const content = message?.content
      if (!Array.isArray(content)) return
      for (const rawBlock of content) {
        const block = asRecord(rawBlock)
        if (!block || block.type !== 'tool_result') continue
        const toolCallId = typeof block.tool_use_id === 'string' ? block.tool_use_id : ''
        if (!toolCallId) continue
        const existing = turn.toolCalls.get(toolCallId)
        if (!existing) continue
        const isError = block.is_error === true
        const output = extractToolResultText(block.content)
        const updated: RecordedToolCall = {
          ...existing,
          status: isError ? 'failed' : 'completed',
          ...(output ? { output } : {}),
          ...(isError ? { isError: true } : {}),
        }
        turn.toolCalls.set(toolCallId, updated)
        turn.onEvent?.({
          type: 'tool_call',
          toolCallId,
          ...(updated.name ? { name: updated.name } : {}),
          title: updated.title,
          ...(updated.kind ? { kind: updated.kind } : {}),
          status: updated.status,
          ...(updated.input ? { input: updated.input } : {}),
          ...(updated.output ? { output: updated.output } : {}),
          ...(updated.locations ? { locations: updated.locations } : {}),
          ...(updated.diffs ? { diffs: updated.diffs } : {}),
          ...(updated.isError ? { isError: true } : {}),
        })
      }
      return
    }

    if (msg.type === 'result') {
      const usage = extractClaudeUsage(msg.usage)
      if (usage) {
        turn.usage = usage
        turn.onEvent?.({ type: 'usage', usage })
      }
      const isError = msg.is_error === true
      const resultText = typeof msg.result === 'string' ? msg.result.trim() : ''
      if (isError) {
        const errMsg = resultText || (typeof msg.subtype === 'string' ? msg.subtype : 'Claude Code turn failed.')
        turn.reject(new Error(`Claude Code: ${errMsg}`))
        return
      }
      if (!turn.text.trim() && resultText) {
        turn.text = resultText
        turn.onEvent?.({ type: 'text', text: resultText })
      }
      const stopReason =
        typeof msg.stop_reason === 'string' && msg.stop_reason.trim() ? msg.stop_reason.trim() : 'end_turn'
      session.turns += 1
      session.lastUsedAt = Date.now()
      turn.resolve({
        provider: 'claude',
        sessionId: session.bridgeSessionId,
        text: turn.text.trim(),
        thoughts: turn.thoughts.trim(),
        stopReason,
        ...(session.model ? { model: session.model } : {}),
        ...(session.agent ? { agent: session.agent } : {}),
        ...(session.effort ? { effort: session.effort } : {}),
        permissionMode: session.permissionMode,
        toolCalls: [...turn.toolCalls.values()],
        ...(turn.usage ? { usage: turn.usage } : {}),
      })
    }
  }

  const spawnSession = async (input: {
    bridgeSessionId: string
    cwd: string
    model?: string
    effort?: string
    agent?: string
    permissionMode: PermissionMode
    resumeSessionId?: string
    sessionApproved?: boolean
    createdAt?: number
    turns?: number
  }): Promise<ClaudeSession> => {
    const args = [
      ...prefix,
      ...buildClaudeStreamArgs({
        model: input.model,
        effort: input.effort,
        agent: input.agent,
        permissionMode: input.permissionMode,
        resumeSessionId: input.resumeSessionId,
      }),
    ]
    const child = spawn(program, args, {
      cwd: input.cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    child.stdin.on('error', () => undefined)

    await new Promise<void>((resolve, reject) => {
      child.once('spawn', resolve)
      child.once('error', (error: NodeJS.ErrnoException) => {
        reject(error.code === 'ENOENT' ? missingError() : new Error(`${program} could not be started: ${error.message}`))
      })
    })

    const now = Date.now()
    const session: ClaudeSession = {
      bridgeSessionId: input.bridgeSessionId,
      ...(input.resumeSessionId ? { nativeSessionId: input.resumeSessionId } : {}),
      cwd: input.cwd,
      child,
      stderr: [],
      closed: false,
      reqSeq: 1,
      controlWaiters: new Map(),
      ...(input.model && input.model !== 'default' ? { model: input.model } : {}),
      ...(input.effort ? { effort: input.effort } : {}),
      ...(input.agent ? { agent: input.agent } : {}),
      permissionMode: input.permissionMode,
      sessionApproved: Boolean(input.sessionApproved),
      createdAt: input.createdAt ?? now,
      lastUsedAt: now,
      turns: input.turns ?? 0,
    }

    readLines(child.stderr, (line) => {
      session.stderr.push(line)
      if (session.stderr.length > MAX_STDERR_LINES) session.stderr.shift()
    })
    readLines(child.stdout, (line) => handleStdoutMessage(session, line))

    child.once('exit', (code) => {
      session.closed = true
      const detail = session.stderr.at(-1)
      const err = new Error(
        detail ? `Claude Code exited (${String(code)}): ${detail}` : `Claude Code exited with code ${String(code)}.`,
      )
      for (const waiter of session.controlWaiters.values()) {
        clearTimeout(waiter.timer)
        waiter.reject(err)
      }
      session.controlWaiters.clear()
      if (session.activeTurn) {
        const active = session.activeTurn
        session.activeTurn = undefined
        active.reject(err)
      }
      if (sessions.get(session.bridgeSessionId) === session) {
        sessions.delete(session.bridgeSessionId)
        clearIdleTimer(session.bridgeSessionId)
      }
    })

    try {
      await sendControl(session, { subtype: 'initialize' }, waits.reply)
    } catch (error) {
      session.closed = true
      await terminateChild(child)
      throw error
    }

    sessions.set(session.bridgeSessionId, session)
    return session
  }

  const resetLogin = async (): Promise<void> => {
    const current = loginChild
    loginChild = undefined
    if (current) await terminateChild(current)
  }

  const runTurn = async (request: TurnRequest): Promise<TurnResult> => {
    if (!request.prompt.trim()) throw new Error('Prompt must not be empty.')
    const desiredMode = request.permissionMode ?? 'supervised'

    let session: ClaudeSession | undefined
    if (request.sessionId) {
      const existing = sessions.get(request.sessionId)
      if (!existing || existing.closed) {
        throw new Error(`Session "${request.sessionId}" is not active. Omit sessionId to start a new session.`)
      }
      if (existing.activeTurn) {
        throw new Error(`Session "${request.sessionId}" is already running a turn.`)
      }
      session = existing
      // Claude Code v2 does not support `set_effort` as a live control request; respawn with `--resume` when effort changes.
      const effortChanged = Boolean(request.effort && request.effort !== session.effort)
      const agentChanged = Boolean(request.agent && request.agent !== session.agent)
      if ((effortChanged || agentChanged) && session.nativeSessionId) {
        const meta = {
          bridgeSessionId: session.bridgeSessionId,
          cwd: session.cwd,
          resumeSessionId: session.nativeSessionId,
          model: request.model ?? session.model,
          effort: request.effort ?? session.effort,
          agent: request.agent ?? session.agent,
          permissionMode: desiredMode,
          sessionApproved: session.sessionApproved,
          createdAt: session.createdAt,
          turns: session.turns,
        }
        await closeSession(session.bridgeSessionId)
        session = await spawnSession(meta)
      }
    } else {
      const bridgeSessionId = `claude-${sequence++}`
      session = await spawnSession({
        bridgeSessionId,
        cwd: request.cwd,
        model: request.model,
        effort: request.effort,
        agent: request.agent,
        permissionMode: desiredMode,
      })
    }

    clearIdleTimer(session.bridgeSessionId)

    // Live model & permission mode updates on warm sessions.
    if (request.model && request.model !== 'default' && request.model !== session.model) {
      await sendControl(session, { subtype: 'set_model', model: request.model }, waits.reply)
      session.model = request.model
    }
    if (desiredMode !== session.permissionMode) {
      await sendControl(
        session,
        { subtype: 'set_permission_mode', mode: claudePermissionModeFor(desiredMode) },
        waits.reply,
      ).catch(() => undefined)
      session.permissionMode = desiredMode
    }

    let aborted = false
    const onAbort = () => {
      aborted = true
      if (session && !session.closed) {
        void sendControl(session, { subtype: 'interrupt' }, Math.min(3_000, waits.reply)).catch(() => undefined)
      }
    }
    if (request.signal) {
      if (request.signal.aborted) {
        touchIdleTimer(session.bridgeSessionId)
        throw new Error('Cancelled before prompt started.')
      }
      request.signal.addEventListener('abort', onAbort, { once: true })
    }

    let turnTimer: NodeJS.Timeout | undefined
    let maxTimer: NodeJS.Timeout | undefined
    try {
      return await new Promise<TurnResult>((resolve, reject) => {
        const armStallTimer = () => {
          if (turnTimer) clearTimeout(turnTimer)
          turnTimer = setTimeout(() => {
            onAbort()
            reject(new Error(`Claude Code turn received no activity for ${formatSeconds(waits.prompt)}`))
          }, waits.prompt)
          turnTimer.unref()
        }
        armStallTimer()
        const hardCap = Math.max(waits.prompt * 4, 2 * 60 * 60_000)
        maxTimer = setTimeout(() => {
          onAbort()
          reject(new Error(`Claude Code turn exceeded maximum duration of ${formatSeconds(hardCap)}`))
        }, hardCap)
        maxTimer.unref()

        session!.activeTurn = {
          text: '',
          thoughts: '',
          streamedText: false,
          streamedThoughts: false,
          toolCalls: new Map(),
          permissionMode: desiredMode,
          ...(request.delegateHostPermissions ? { delegateHostPermissions: true } : {}),
          onEvent: request.onEvent,
          onPermission: request.onPermission,
          touchActivity: armStallTimer,
          resolve,
          reject,
        }

        const userContent =
          request.images && request.images.length > 0
            ? [
                ...request.images.map((image) => ({
                  type: 'image',
                  source: { type: 'base64', media_type: image.mimeType, data: image.data },
                })),
                { type: 'text', text: request.prompt },
              ]
            : request.prompt
        writeLine(session!, {
          type: 'user',
          message: { role: 'user', content: userContent },
        })
      })
    } catch (error) {
      if (aborted) {
        return {
          provider: 'claude',
          sessionId: session.bridgeSessionId,
          text: session.activeTurn?.text.trim() ?? '',
          thoughts: session.activeTurn?.thoughts.trim() ?? '',
          stopReason: 'cancelled',
          ...(session.model ? { model: session.model } : {}),
          ...(session.agent ? { agent: session.agent } : {}),
          ...(session.effort ? { effort: session.effort } : {}),
          permissionMode: session.permissionMode,
          toolCalls: session.activeTurn ? [...session.activeTurn.toolCalls.values()] : [],
        }
      }
      throw error
    } finally {
      if (turnTimer) clearTimeout(turnTimer)
      if (maxTimer) clearTimeout(maxTimer)
      request.signal?.removeEventListener('abort', onAbort)
      session.activeTurn = undefined
      if (session.pendingClose) {
        void closeSession(session.bridgeSessionId)
      } else if (sessions.has(session.bridgeSessionId) && !session.closed) {
        touchIdleTimer(session.bridgeSessionId)
      }
    }
  }

  return {
    id: 'claude',
    resetLogin,

    async status(): Promise<ProviderStatus> {
      const base: ProviderStatus = {
        provider: 'claude',
        installed: true,
        signedIn: false,
      }

      let version: string | undefined
      try {
        const versionOutput = await runCliCollect(program, [...prefix, '--version'], env, waits.probe)
        version = parseVersion(`${versionOutput.stdout} ${versionOutput.stderr}`)
        if (versionOutput.code !== 0) {
          return { ...base, ...(version ? { version } : {}), issue: 'claude is installed but failed to run `--version`.' }
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          return { ...base, installed: false, issue: missingError().message }
        }
        return { ...base, issue: (error as Error).message }
      }

      let auth: ReturnType<typeof parseClaudeAuthStatus>
      try {
        const authOutput = await runCliCollect(program, [...prefix, 'auth', 'status'], env, waits.probe)
        auth = parseClaudeAuthStatus(authOutput)
      } catch (error) {
        return { ...base, ...(version ? { version } : {}), issue: (error as Error).message }
      }

      if (!auth.signedIn) {
        return {
          ...base,
          ...(version ? { version } : {}),
          issue: 'Claude Code is installed but not signed in. Run `/claude-login` or `claude auth login`.',
        }
      }

      // Probe the live model catalog, effort tiers, and agents via `initialize` control request.
      let models: ModelOption[] = []
      let defaultModel: string | undefined
      let agents: AgentOption[] = []
      let account = auth.account
      const probeId = `probe-${sequence++}`
      try {
        const session = await spawnSession({
          bridgeSessionId: probeId,
          cwd: process.cwd(),
          permissionMode: 'read-only',
        })
        try {
          const init = (await sendControl(session, { subtype: 'initialize' }, waits.probe)) as Record<string, unknown>
          const parsedModels = parseClaudeInitializeModels(init?.models)
          models = parsedModels.models
          defaultModel = parsedModels.defaultModel
          agents = parseClaudeAgents(init?.agents)
          const initAccount = asRecord(init?.account)
          if (typeof initAccount?.email === 'string' && initAccount.email.trim()) {
            account = initAccount.email.trim()
          }
        } finally {
          await closeSession(probeId)
        }
      } catch (error) {
        return {
          ...base,
          ...(version ? { version } : {}),
          signedIn: true,
          ...(account ? { account } : {}),
          issue: `Signed in, but could not probe models: ${(error as Error).message}`,
        }
      }

      return {
        provider: 'claude',
        installed: true,
        ...(version ? { version } : {}),
        signedIn: true,
        ...(account ? { account } : {}),
        ...(models.length > 0 ? { models } : {}),
        ...(defaultModel ? { defaultModel } : {}),
        ...(agents.length > 0 ? { agents } : {}),
      }
    },

    async loginStart(loginOptions: ClaudeLoginOptions = {}): Promise<ClaudeLoginFlow> {
      await resetLogin()
      const args = [...prefix, 'auth', 'login']
      if (loginOptions.method === 'console') args.push('--console')
      else if (loginOptions.method === 'sso') args.push('--sso')
      else args.push('--claudeai')

      const child = spawn(program, args, { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
      child.stdin.on('error', () => undefined)
      await new Promise<void>((resolve, reject) => {
        child.once('spawn', resolve)
        child.once('error', (error: NodeJS.ErrnoException) => {
          reject(error.code === 'ENOENT' ? missingError() : new Error(`${program} could not be started: ${error.message}`))
        })
      })
      loginChild = child

      const lines: string[] = []
      let foundUrl: string | undefined
      const exitPromise = new Promise<number | null>((resolve) => {
        child.once('exit', (code) => {
          if (loginChild === child) loginChild = undefined
          resolve(code)
        })
      })

      await new Promise<void>((resolve) => {
        let settled = false
        const done = () => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          resolve()
        }
        const timer = setTimeout(done, Math.min(3_000, waits.loginStart))
        timer.unref()
        const onLine = (line: string) => {
          lines.push(line)
          if (!foundUrl) {
            const url = extractClaudeSignInUrl(line)
            if (url) {
              foundUrl = url
              done()
            }
          }
        }
        readLines(child.stdout, onLine)
        readLines(child.stderr, onLine)
        child.once('exit', done)
      })

      const wait = (async (): Promise<{ ok: boolean; error?: string }> => {
        let timer: NodeJS.Timeout | undefined
        const expired = new Promise<'timeout'>((resolve) => {
          timer = setTimeout(() => resolve('timeout'), waits.loginFinish)
          timer.unref()
        })
        const outcome = await Promise.race([exitPromise, expired])
        clearTimeout(timer)
        if (outcome === 'timeout') {
          await terminateChild(child)
          return {
            ok: false,
            error: `claude auth login did not finish within ${Math.round(waits.loginFinish / 60_000)} minutes.`,
          }
        }
        if (outcome === 0) return { ok: true }
        const reason = lines.at(-1)
        return {
          ok: false,
          error: reason ? `claude: ${reason}` : `claude auth login exited with code ${String(outcome)}.`,
        }
      })()

      const instructions = foundUrl
        ? `Open ${foundUrl} to finish signing in to Claude Code.`
        : lines.length > 0
          ? lines.join('\n')
          : 'Complete Claude Code sign-in in your browser, or run `claude auth login` in a terminal.'

      return {
        ...(foundUrl ? { url: foundUrl } : {}),
        instructions,
        wait,
      }
    },

    async loginSubmit(code: string): Promise<{ ok: boolean; error?: string }> {
      if (!code.trim()) return { ok: false, error: 'No authorization code was given.' }
      if (!loginChild || loginChild.exitCode !== null) {
        return { ok: false, error: 'No Claude Code sign-in is waiting. Start `/claude-login` first.' }
      }
      loginChild.stdin.write(`${code.replace(/[\r\n]+/g, ' ').trim()}\n`)
      return { ok: true }
    },

    async logout(): Promise<{ ok: boolean; error?: string }> {
      await Promise.all([resetLogin(), ...[...sessions.keys()].map((id) => closeSession(id))])
      try {
        const result = await runCliCollect(program, [...prefix, 'auth', 'logout'], env, waits.probe)
        if (result.code === 0) return { ok: true }
        const detail = `${result.stderr} ${result.stdout}`.trim()
        return { ok: false, error: detail || `claude auth logout exited with code ${String(result.code)}.` }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          return { ok: false, error: missingError().message }
        }
        return { ok: false, error: (error as Error).message }
      }
    },

    runTurn,
    listSessions() {
      const list: SessionSummary[] = []
      for (const [id, session] of sessions) {
        if (session.closed) {
          sessions.delete(id)
          clearIdleTimer(id)
          continue
        }
        list.push({
          sessionId: session.bridgeSessionId,
          provider: 'claude',
          cwd: session.cwd,
          ...(session.model ? { model: session.model } : {}),
          ...(session.agent ? { agent: session.agent } : {}),
          ...(session.effort ? { effort: session.effort } : {}),
          permissionMode: session.permissionMode,
          createdAt: session.createdAt,
          lastUsedAt: session.lastUsedAt,
          turns: session.turns,
        })
      }
      return list
    },
    closeSession,
    async closeAll() {
      await Promise.all([resetLogin(), ...[...sessions.keys()].map((id) => closeSession(id))])
    },
    async drainAll() {
      const idleIds: string[] = []
      for (const [id, session] of sessions) {
        if (session.activeTurn) {
          session.pendingClose = true
          clearIdleTimer(id)
        } else {
          idleIds.push(id)
        }
      }
      await Promise.all([resetLogin(), ...idleIds.map((id) => closeSession(id))])
    },
  }
}
