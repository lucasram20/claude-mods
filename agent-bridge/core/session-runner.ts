import type { AcpClient } from './acp-client.ts'
import { normalizeAcpPath } from './tool-normalize.ts'
import {
  evaluatePermissionPolicy,
  parsePermissionPrompt,
  pickPermissionDecision,
  toAcpPermissionResult,
  type RawPermissionRequest,
} from './permissions.ts'
import type {
  AcpConfigOption,
  PermissionMode,
  PlanEntry,
  ProviderId,
  RecordedToolCall,
  SessionSummary,
  ToolCallDiff,
  TurnEvent,
  TurnRequest,
  TurnResult,
  TurnUsage,
} from './types.ts'

export interface ManagedSession {
  bridgeSessionId: string
  nativeSessionId: string
  provider: ProviderId
  cwd: string
  client: AcpClient
  configOptions: AcpConfigOption[]
  configUpdateCount: number
  configWaiters: Set<() => void>
  hiddenToolCallIds: Set<string>
  model?: string
  agent?: string
  effort?: string
  permissionMode: PermissionMode
  sessionApproved: boolean
  createdAt: number
  lastUsedAt: number
  turns: number
  /** Set by `drainAll()` (e.g. plugin reload) so active turns finish cleanly before the session closes. */
  pendingClose?: boolean
  activeTurn?: ActiveTurnState
}

interface ActiveTurnState {
  text: string
  thoughts: string
  toolCalls: Map<string, RecordedToolCall>
  usage?: TurnUsage
  permissionMode: PermissionMode
  delegateHostPermissions?: boolean
  onEvent?: (event: TurnEvent) => void
  onPermission?: TurnRequest['onPermission']
}

export interface SessionLifecycleHooks {
  /** Spawns and initializes a fresh ACP session in `cwd`. */
  openSession(input: {
    cwd: string
    onNotification: (method: string, params: unknown) => void
    onRequest: (method: string, params: unknown) => Promise<unknown>
  }): Promise<{
    client: AcpClient
    nativeSessionId: string
    configOptions: AcpConfigOption[]
  }>
  /** Applies provider-specific config options (`agent`, `model`, `effort`, `autopilot`) before prompting. */
  configureSession(session: ManagedSession, request: TurnRequest): Promise<void>
}

export interface SessionPoolOptions {
  provider: ProviderId
  prefix: string
  promptTimeoutMs: number
  replyTimeoutMs: number
  idleTimeoutMs: number
  hooks: SessionLifecycleHooks
}

const MAX_TOOL_OUTPUT_CHARS = 16_000

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function extractChunkText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content.map((part) => extractChunkText(part)).join('')
  }
  const record = asRecord(content)
  if (!record) return ''
  if (typeof record.text === 'string') return record.text
  const nested = asRecord(record.content)
  if (nested && typeof nested.text === 'string') return nested.text
  const resource = asRecord(record.resource)
  if (resource && typeof resource.text === 'string') return resource.text
  return ''
}

function extractLocations(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const paths: string[] = []
  for (const item of value) {
    if (typeof item === 'string' && item.trim()) {
      paths.push(normalizeAcpPath(item))
      continue
    }
    const record = asRecord(item)
    const candidate = typeof record?.path === 'string' ? record.path.trim() : undefined
    if (candidate) paths.push(normalizeAcpPath(candidate))
  }
  return paths.length > 0 ? paths : undefined
}

function extractToolDiffs(content: unknown): ToolCallDiff[] | undefined {
  if (!Array.isArray(content)) return undefined
  const diffs: ToolCallDiff[] = []
  for (const item of content) {
    const record = asRecord(item)
    if (!record || record.type !== 'diff') continue
    const rawPath = typeof record.path === 'string' && record.path.trim() ? record.path.trim() : 'file'
    const oldText = typeof record.oldText === 'string' ? record.oldText : undefined
    const newText = typeof record.newText === 'string' ? record.newText : undefined
    diffs.push({
      path: normalizeAcpPath(rawPath),
      ...(oldText !== undefined ? { oldText } : {}),
      ...(newText !== undefined ? { newText } : {}),
    })
  }
  return diffs.length > 0 ? diffs : undefined
}

function extractToolInput(
  rawInput: unknown,
  args: unknown,
  locations?: readonly string[],
): Record<string, unknown> | undefined {
  for (const candidate of [rawInput, args]) {
    const record = asRecord(candidate)
    if (record && Object.keys(record).length > 0) return record
    if (typeof candidate === 'string' && candidate.trim()) {
      try {
        const parsed = JSON.parse(candidate)
        const parsedRecord = asRecord(parsed)
        if (parsedRecord && Object.keys(parsedRecord).length > 0) return parsedRecord
      } catch {
        return { input: candidate.trim().slice(0, 2_000) }
      }
    }
  }
  if (locations && locations.length > 0) {
    return locations.length === 1 ? { path: locations[0] } : { paths: [...locations] }
  }
  return undefined
}

function cleanShellOutputWrapper(text: string): string {
  const normalized = text.replace(/\r\n/g, '\n').trim()
  // Antigravity ACP wraps run_command output with "Command exited with code N.\n\nCommand output:\n..."
  const agyMatch = /^Command exited with code (\d+)\.\s*\n+Command output:\n([\s\S]*)$/.exec(normalized)
  if (agyMatch?.[2] !== undefined) {
    const body = agyMatch[2].trim()
    return agyMatch[1] === '0' ? body : body ? `${body}\n\nExit code: ${agyMatch[1]}` : `Exit code: ${agyMatch[1]}`
  }
  // Kiro ACP wraps shell output with "Output:\n...\n\nExit Code: N"
  const kiroMatch = /^Output:\n([\s\S]*?)\n+Exit Code:\s*(\d+)$/.exec(normalized)
  if (kiroMatch?.[1] !== undefined) {
    const body = kiroMatch[1].trim()
    return kiroMatch[2] === '0' ? body : body ? `${body}\n\nExit code: ${kiroMatch[2]}` : `Exit code: ${kiroMatch[2]}`
  }
  // Kiro ACP wraps read_file output in <file name="..." ...>\n<content>\n...\n</content>\n</file>
  const kiroFile = /^<file\b[^>]*>\s*<content>\n?([\s\S]*?)\n?<\/content>\s*<\/file>$/.exec(normalized)
  if (kiroFile?.[1] !== undefined) return kiroFile[1].trimEnd()
  return normalized
}

function combineToolOutputs(contentText: string, rawOutputText: string): string {
  const a = cleanShellOutputWrapper(contentText)
  const b = cleanShellOutputWrapper(rawOutputText)
  if (!a) return b.slice(0, MAX_TOOL_OUTPUT_CHARS)
  if (!b) return a.slice(0, MAX_TOOL_OUTPUT_CHARS)
  // Prefer clean non-duplicated output when both content and rawOutput report the same payload.
  if (a === b || a.includes(b)) return (b.length > 0 && a.length > b.length && b.length >= a.length * 0.5 ? b : a).slice(0, MAX_TOOL_OUTPUT_CHARS)
  if (b.includes(a)) return b.slice(0, MAX_TOOL_OUTPUT_CHARS)
  const stripExit = (s: string) => s.replace(/\n+Exit code:\s*\d+\s*$/i, '').trim()
  if (stripExit(a) && stripExit(a) === stripExit(b)) return (a.length >= b.length ? a : b).slice(0, MAX_TOOL_OUTPUT_CHARS)
  return `${a}\n${b}`.slice(0, MAX_TOOL_OUTPUT_CHARS)
}

function formatDiffSnippet(path: string, oldText: string | undefined, newText: string | undefined): string {
  const header = `[diff: ${normalizeAcpPath(path)}]`
  if (oldText === undefined && newText === undefined) return header
  const oldLines = (oldText ?? '').split(/\r?\n/).slice(0, 20).map((line) => `- ${line}`)
  const newLines = (newText ?? '').split(/\r?\n/).slice(0, 20).map((line) => `+ ${line}`)
  const body = [...(oldText ? oldLines : []), ...(newText ? newLines : [])].join('\n')
  return body ? `${header}\n${body}` : header
}

function extractToolContent(content: unknown): string {
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const item of content.slice(0, 12)) {
    const record = asRecord(item)
    if (!record) {
      if (typeof item === 'string' && item.trim()) parts.push(item.trim())
      continue
    }
    if (record.type === 'diff') {
      const path = typeof record.path === 'string' && record.path.trim() ? record.path.trim() : 'file'
      const oldText = typeof record.oldText === 'string' ? record.oldText : undefined
      const newText = typeof record.newText === 'string' ? record.newText : undefined
      parts.push(formatDiffSnippet(path, oldText, newText))
    } else if (record.type === 'content') {
      const text = extractChunkText(record.content)
      if (text.trim()) parts.push(text.trim())
    } else if (record.type === 'terminal') {
      const terminalId = typeof record.terminalId === 'string' ? record.terminalId : ''
      if (terminalId) parts.push(`[terminal: ${terminalId}]`)
    } else {
      const text = extractChunkText(record)
      if (text.trim()) parts.push(text.trim())
    }
  }
  return parts.join('\n').slice(0, MAX_TOOL_OUTPUT_CHARS)
}

function extractRawOutput(rawOutput: unknown): string {
  if (typeof rawOutput === 'string') return rawOutput.trim().slice(0, MAX_TOOL_OUTPUT_CHARS)
  const record = asRecord(rawOutput)
  if (record) {
    const exitCode = finiteNumber(record.exitCode) ?? finiteNumber(record.exit_code)
    const text =
      (typeof record.output === 'string' && record.output) ||
      (typeof record.stdout === 'string' && record.stdout) ||
      (typeof record.text === 'string' && record.text) ||
      (typeof record.content === 'string' && record.content) ||
      (typeof record.error === 'string' && record.error) ||
      (typeof record.message === 'string' && record.message)
    if (text && text.trim()) {
      const cleaned = cleanShellOutputWrapper(text)
      if (exitCode !== undefined && exitCode !== 0 && !/exit\s*code/i.test(cleaned)) {
        return `${cleaned}\n\nExit code: ${exitCode}`.slice(0, MAX_TOOL_OUTPUT_CHARS)
      }
      return cleaned.slice(0, MAX_TOOL_OUTPUT_CHARS)
    }
    try {
      const encoded = JSON.stringify(record, null, 2)
      if (encoded && encoded !== '{}') return encoded.slice(0, MAX_TOOL_OUTPUT_CHARS)
    } catch {
      return ''
    }
  }
  if (Array.isArray(rawOutput)) {
    const joined = extractToolContent(rawOutput)
    if (joined) return joined
  }
  return ''
}

function extractUsage(value: unknown): TurnUsage | undefined {
  const root = asRecord(value)
  if (!root) return undefined
  // Antigravity ACP emits detailed per-turn usage nested inside `_meta.antigravity.turnUsage`.
  const agyTurnUsage = asRecord(asRecord(asRecord(root._meta)?.antigravity)?.turnUsage)
  const record = agyTurnUsage ?? root
  const inputTokens = finiteNumber(record.inputTokens) ?? finiteNumber(record.input_tokens)
  const outputTokens = finiteNumber(record.outputTokens) ?? finiteNumber(record.output_tokens)
  const cachedReadTokens = finiteNumber(record.cachedReadTokens) ?? finiteNumber(record.cached_read_tokens)
  const cachedWriteTokens = finiteNumber(record.cachedWriteTokens) ?? finiteNumber(record.cached_write_tokens)
  const thoughtTokens = finiteNumber(record.thoughtTokens) ?? finiteNumber(record.thought_tokens)
  const totalTokens =
    finiteNumber(record.totalTokens) ??
    finiteNumber(record.total_tokens) ??
    finiteNumber(root.used)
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

function mergeUsage(previous: TurnUsage | undefined, next: TurnUsage | undefined): TurnUsage | undefined {
  if (!next) return previous
  return { ...previous, ...next }
}

function extractKiroBreakdownUsage(meta: unknown): TurnUsage | undefined {
  const root = asRecord(meta)
  const kiro = asRecord(root?.kiro)
  const breakdown = asRecord(kiro?.breakdown)
  if (!breakdown) return undefined
  const tools = finiteNumber(asRecord(breakdown.tools)?.tokens) ?? 0
  const prompts = finiteNumber(asRecord(breakdown.yourPrompts)?.tokens) ?? 0
  const contextFiles = finiteNumber(asRecord(breakdown.contextFiles)?.tokens) ?? 0
  const sessionFiles = finiteNumber(asRecord(breakdown.sessionFiles)?.tokens) ?? 0
  const memory = finiteNumber(asRecord(breakdown.memory)?.tokens) ?? 0
  const responses = finiteNumber(asRecord(breakdown.kiroResponses)?.tokens) ?? 0
  const inputTokens = tools + prompts + contextFiles + sessionFiles + memory
  const totalTokens = inputTokens + responses
  if (totalTokens <= 0) return undefined
  return {
    inputTokens,
    ...(responses > 0 ? { outputTokens: responses } : {}),
    totalTokens,
  }
}

export function extractConfigOptions(value: unknown): AcpConfigOption[] {
  const record = asRecord(value)
  const raw = record?.configOptions
  if (!Array.isArray(raw)) return []
  return raw.filter((item): item is AcpConfigOption => {
    const entry = asRecord(item)
    return typeof entry?.id === 'string' && typeof entry.type === 'string'
  })
}

/**
 * Sets a single ACP session config option while preserving any fresher `config_option_update`
 * notification the agent emitted while the write was in flight (matches T3 Code's Kiro guard).
 */
export async function setSessionConfigOption(
  session: ManagedSession,
  configId: string,
  value: string,
  timeoutMs: number,
): Promise<void> {
  const updatesBefore = session.configUpdateCount
  const reply = await session.client.request(
    'session/set_config_option',
    { sessionId: session.nativeSessionId, configId, value },
    timeoutMs,
  )
  if (reply.error) {
    throw new Error(`${session.provider} rejected ${configId}=${value}: ${reply.error.message} (code ${reply.error.code})`)
  }
  if (session.configUpdateCount === updatesBefore) {
    const updated = extractConfigOptions(reply.result)
    if (updated.length > 0) {
      session.configOptions = updated
      for (const notify of session.configWaiters) notify()
    }
  }
}

/**
 * Waits briefly for a `config_option_update` matching `predicate`.
 * Matches T3 Code's bounded wait for Kiro to advertise `effortLevel` after a model switch.
 */
export async function waitForConfigOptions(
  session: ManagedSession,
  predicate: (options: readonly AcpConfigOption[]) => boolean,
  timeoutMs: number,
): Promise<boolean> {
  if (predicate(session.configOptions)) return true
  if (timeoutMs <= 0) return false
  return new Promise((resolve) => {
    const done = (matched: boolean) => {
      clearTimeout(timer)
      session.configWaiters.delete(check)
      resolve(matched)
    }
    const check = () => {
      if (predicate(session.configOptions)) done(true)
    }
    const timer = setTimeout(() => done(predicate(session.configOptions)), timeoutMs)
    timer.unref()
    session.configWaiters.add(check)
  })
}

/**
 * Manages warm ACP sessions for one provider: lazy spawn, multi-turn reuse,
 * `session/update` streaming, `session/request_permission` enforcement,
 * `AbortSignal` cancellation, and idle/exit cleanup.
 */
export function createSessionPool(options: SessionPoolOptions) {
  const sessions = new Map<string, ManagedSession>()
  const timers = new Map<string, NodeJS.Timeout>()
  let sequence = 1

  const clearIdleTimer = (id: string) => {
    const timer = timers.get(id)
    if (timer) {
      clearTimeout(timer)
      timers.delete(id)
    }
  }

  const closeSession = async (bridgeSessionId: string): Promise<boolean> => {
    clearIdleTimer(bridgeSessionId)
    const session = sessions.get(bridgeSessionId)
    if (!session) return false
    sessions.delete(bridgeSessionId)
    if (!session.client.isClosed()) {
      await session.client
        .request('session/close', { sessionId: session.nativeSessionId }, Math.min(3_000, options.replyTimeoutMs))
        .catch(() => undefined)
      await session.client.close()
    }
    return true
  }

  const touchIdleTimer = (bridgeSessionId: string) => {
    clearIdleTimer(bridgeSessionId)
    if (options.idleTimeoutMs <= 0) return
    const timer = setTimeout(() => {
      void closeSession(bridgeSessionId)
    }, options.idleTimeoutMs)
    timer.unref()
    timers.set(bridgeSessionId, timer)
  }

  const attachNotification = (session: ManagedSession, method: string, params: unknown) => {
    if (method !== 'session/update') return
    const payload = asRecord(params)
    if (!payload) return
    if (typeof payload.sessionId === 'string' && payload.sessionId !== session.nativeSessionId) return
    const update = asRecord(payload.update)
    if (!update) return
    const kind = update.sessionUpdate

    if (kind === 'config_option_update') {
      const next = extractConfigOptions(update)
      if (next.length > 0) {
        session.configOptions = next
        session.configUpdateCount += 1
        for (const notify of session.configWaiters) notify()
      }
      return
    }

    const turn = session.activeTurn
    if (!turn) return

    const emitEvent = (event: TurnEvent) => {
      try {
        turn.onEvent?.(event)
      } catch {
        // Never break an active ACP session if a host UI listener throws.
      }
    }

    if (kind === 'agent_message_chunk' || kind === 'agent_message') {
      const text = extractChunkText(update.content)
      if (text) {
        turn.text += text
        emitEvent({ type: 'text', text })
      }
      return
    }

    if (kind === 'agent_thought_chunk' || kind === 'agent_thought') {
      const text = extractChunkText(update.content)
      if (text) {
        turn.thoughts += text
        emitEvent({ type: 'thought', text })
      }
      return
    }

    if (kind === 'usage_update') {
      const usage = extractUsage(update)
      if (usage) {
        turn.usage = mergeUsage(turn.usage, usage)
        emitEvent({ type: 'usage', usage: turn.usage! })
      }
      return
    }

    if (kind === 'session_info_update') {
      const kiroUsage = extractKiroBreakdownUsage(update._meta)
      if (kiroUsage) {
        turn.usage = mergeUsage(turn.usage, kiroUsage)
        emitEvent({ type: 'usage', usage: turn.usage! })
      }
      return
    }

    if ((kind === 'plan' || kind === 'plan_update') && Array.isArray(update.entries)) {
      const entries: PlanEntry[] = []
      for (const rawEntry of update.entries) {
        const entry = asRecord(rawEntry)
        const content = typeof entry?.content === 'string' ? entry.content.trim() : ''
        if (!content) continue
        const status = typeof entry?.status === 'string' && entry.status.trim() ? entry.status.trim() : 'pending'
        entries.push({ content, status })
      }
      if (entries.length > 0) {
        emitEvent({ type: 'plan', entries })
      }
      return
    }

    if (kind === 'tool_call' || kind === 'tool_call_update' || kind === 'tool_call_content_chunk') {
      const toolCallId = typeof update.toolCallId === 'string' ? update.toolCallId : `call-${turn.toolCalls.size + 1}`
      // Drop Kiro internal background calls (`fetch_cloud_config` and contextual hook invocations) so they never pollute user tool cards.
      const kiroMeta = asRecord(asRecord(update._meta)?.kiro)
      const isKiroInternal =
        session.provider === 'kiro' &&
        (kiroMeta?.toolId === 'fetch_cloud_config' ||
          kiroMeta?.actionType === 'ContextualHookInvoked' ||
          update.name === 'ContextualHookInvoked' ||
          toolCallId.endsWith('-hook') ||
          (typeof update.title === 'string' && /^ContextualHookInvoked\b/i.test(update.title.trim())))
      if (isKiroInternal) {
        session.hiddenToolCallIds.add(toolCallId)
      }
      if (session.hiddenToolCallIds.has(toolCallId)) {
        if (update.status === 'completed' || update.status === 'failed') {
          session.hiddenToolCallIds.delete(toolCallId)
        }
        return
      }
      const existing = turn.toolCalls.get(toolCallId)
      const name = (typeof update.name === 'string' && update.name.trim()) || existing?.name
      const title =
        (typeof update.title === 'string' && update.title.trim()) ||
        existing?.title ||
        name ||
        (typeof update.kind === 'string' ? update.kind : 'Tool call')
      const toolKind = (typeof update.kind === 'string' && update.kind) || existing?.kind
      const status = (typeof update.status === 'string' && update.status) || existing?.status
      const locations = extractLocations(update.locations) ?? existing?.locations
      const diffs = extractToolDiffs(update.content) ?? existing?.diffs
      const input = extractToolInput(update.rawInput, update.args, locations) ?? existing?.input
      const chunkOutput = combineToolOutputs(extractToolContent(update.content), extractRawOutput(update.rawOutput))
      const output = chunkOutput || existing?.output
      const isError = status === 'failed' ? true : existing?.isError
      const recorded: RecordedToolCall = {
        id: toolCallId,
        ...(name ? { name } : {}),
        title,
        ...(toolKind ? { kind: toolKind } : {}),
        ...(status ? { status } : {}),
        ...(input ? { input } : {}),
        ...(output ? { output } : {}),
        ...(locations ? { locations } : {}),
        ...(diffs ? { diffs } : {}),
        ...(isError ? { isError } : {}),
      }
      turn.toolCalls.set(toolCallId, recorded)
      emitEvent({
        type: 'tool_call',
        toolCallId,
        ...(name ? { name } : {}),
        title,
        ...(toolKind ? { kind: toolKind } : {}),
        ...(status ? { status } : {}),
        ...(input ? { input } : {}),
        ...(output ? { output } : {}),
        ...(locations ? { locations } : {}),
        ...(diffs ? { diffs } : {}),
        ...(isError ? { isError } : {}),
      })
    }
  }

  const handlePermissionRequest = async (session: ManagedSession, params: unknown): Promise<unknown> => {
    const raw = (asRecord(params) ?? {}) as RawPermissionRequest
    const prompt = parsePermissionPrompt(session.provider, session.bridgeSessionId, raw)
    const activeMode = session.activeTurn?.permissionMode ?? session.permissionMode
    const disposition = evaluatePermissionPolicy({
      mode: activeMode,
      cwd: session.cwd,
      prompt,
      raw,
      sessionApproved: session.sessionApproved,
      delegateHostPermissions: session.activeTurn?.delegateHostPermissions,
    })

    if (disposition === 'allow' || disposition === 'deny') {
      return toAcpPermissionResult(pickPermissionDecision(disposition, prompt))
    }

    const askHost = session.activeTurn?.onPermission
    if (!askHost) {
      // Fail closed when no interactive handler is attached.
      return toAcpPermissionResult(pickPermissionDecision('deny', prompt))
    }

    try {
      const decision = await askHost(prompt)
      if (decision.outcome === 'selected' && decision.rememberForSession && !prompt.isUserQuestion) {
        session.sessionApproved = true
      }
      return toAcpPermissionResult(decision)
    } catch {
      return toAcpPermissionResult({ outcome: 'cancelled' })
    }
  }

  const getOrCreateSession = async (request: TurnRequest): Promise<ManagedSession> => {
    if (request.sessionId) {
      const existing = sessions.get(request.sessionId)
      if (existing && !existing.client.isClosed()) {
        if (request.permissionMode) existing.permissionMode = request.permissionMode
        return existing
      }
      if (existing) sessions.delete(request.sessionId)
      throw new Error(`Session "${request.sessionId}" is not active. Omit sessionId to start a new session.`)
    }

    const bridgeSessionId = `${options.prefix}-${sequence++}`
    let created: ManagedSession | undefined
    const pendingNotifications: { method: string; params: unknown }[] = []

    const opened = await options.hooks.openSession({
      cwd: request.cwd,
      onNotification: (method, params) => {
        if (created) attachNotification(created, method, params)
        else pendingNotifications.push({ method, params })
      },
      onRequest: async (method, params) => {
        if (method === 'session/request_permission' && created) {
          return handlePermissionRequest(created, params)
        }
        const err = new Error(`Unsupported ACP client request: ${method}`) as Error & { code: number }
        err.code = -32601
        throw err
      },
    })

    const now = Date.now()
    created = {
      bridgeSessionId,
      nativeSessionId: opened.nativeSessionId,
      provider: options.provider,
      cwd: request.cwd,
      client: opened.client,
      configOptions: opened.configOptions,
      configUpdateCount: 0,
      configWaiters: new Set(),
      hiddenToolCallIds: new Set(),
      permissionMode: request.permissionMode ?? 'supervised',
      sessionApproved: false,
      createdAt: now,
      lastUsedAt: now,
      turns: 0,
    }
    for (const queued of pendingNotifications) {
      attachNotification(created, queued.method, queued.params)
    }
    sessions.set(bridgeSessionId, created)
    return created
  }

  const runTurn = async (request: TurnRequest): Promise<TurnResult> => {
    if (!request.prompt.trim()) {
      throw new Error('Prompt must not be empty.')
    }
    const session = await getOrCreateSession(request)
    if (session.activeTurn) {
      throw new Error(`Session "${session.bridgeSessionId}" is already running a turn.`)
    }

    clearIdleTimer(session.bridgeSessionId)
    const permissionMode = request.permissionMode ?? session.permissionMode
    session.permissionMode = permissionMode

    const turn: ActiveTurnState = {
      text: '',
      thoughts: '',
      toolCalls: new Map(),
      permissionMode,
      ...(request.delegateHostPermissions ? { delegateHostPermissions: true } : {}),
      onEvent: request.onEvent,
      onPermission: request.onPermission,
    }
    session.activeTurn = turn

    let aborted = false
    let cancelRetryTimer: NodeJS.Timeout | undefined
    const sendCancel = () => {
      if (session.client.isClosed()) return
      void session.client.notify('session/cancel', { sessionId: session.nativeSessionId }).catch(() => undefined)
    }
    const onAbort = () => {
      aborted = true
      sendCancel()
      // Kiro 2.27+ can drop an early `session/cancel` sent right after `session/prompt`; retry once (matches T3 Code).
      cancelRetryTimer = setTimeout(() => {
        if (session.activeTurn === turn) sendCancel()
      }, 600)
      cancelRetryTimer.unref()
    }
    if (request.signal) {
      if (request.signal.aborted) {
        session.activeTurn = undefined
        touchIdleTimer(session.bridgeSessionId)
        throw new Error('Cancelled before prompt started.')
      }
      request.signal.addEventListener('abort', onAbort, { once: true })
    }

    try {
      await options.hooks.configureSession(session, { ...request, permissionMode })
      const promptBlocks: Record<string, unknown>[] = [{ type: 'text', text: request.prompt }]
      for (const image of request.images ?? []) {
        if (!image.data || !image.mimeType) continue
        promptBlocks.push({ type: 'image', data: image.data, mimeType: image.mimeType })
      }
      const reply = await session.client.request(
        'session/prompt',
        {
          sessionId: session.nativeSessionId,
          prompt: promptBlocks,
        },
        options.promptTimeoutMs,
        // Activity-resettable stall timeout: active multi-tool turns keep running past 30m while true stalls still time out.
        { resetOnActivity: true, maxTotalMs: Math.max(options.promptTimeoutMs * 4, 2 * 60 * 60_000) },
      )
      if (reply.error) {
        throw new Error(`${options.provider} answered "${reply.error.message}" (code ${reply.error.code}).`)
      }
      const result = asRecord(reply.result)
      const promptUsage = extractUsage(result?.usage)
      const finalUsage = mergeUsage(turn.usage, promptUsage)
      const stopReason =
        (typeof result?.stopReason === 'string' && result.stopReason) || (aborted ? 'cancelled' : 'end_turn')
      session.turns += 1
      session.lastUsedAt = Date.now()
      return {
        provider: options.provider,
        sessionId: session.bridgeSessionId,
        text: turn.text.trim(),
        thoughts: turn.thoughts.trim(),
        stopReason,
        ...(session.model ? { model: session.model } : {}),
        ...(session.agent ? { agent: session.agent } : {}),
        ...(session.effort ? { effort: session.effort } : {}),
        permissionMode: session.permissionMode,
        toolCalls: [...turn.toolCalls.values()],
        ...(finalUsage ? { usage: finalUsage } : {}),
      }
    } catch (error) {
      if (session.client.isClosed()) {
        sessions.delete(session.bridgeSessionId)
      }
      throw error
    } finally {
      if (cancelRetryTimer) clearTimeout(cancelRetryTimer)
      request.signal?.removeEventListener('abort', onAbort)
      session.activeTurn = undefined
      if (session.pendingClose) {
        void closeSession(session.bridgeSessionId)
      } else if (sessions.has(session.bridgeSessionId)) {
        touchIdleTimer(session.bridgeSessionId)
      }
    }
  }

  const listSessions = (): SessionSummary[] => {
    const list: SessionSummary[] = []
    for (const [id, session] of sessions) {
      if (session.client.isClosed()) {
        sessions.delete(id)
        clearIdleTimer(id)
        continue
      }
      list.push({
        sessionId: session.bridgeSessionId,
        provider: session.provider,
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
  }

  const closeAll = async (): Promise<void> => {
    const ids = [...sessions.keys()]
    await Promise.all(ids.map((id) => closeSession(id)))
  }

  /**
   * Gracefully closes all idle sessions immediately while deferring close of any session
   * currently executing an active turn until that turn finishes. Prevents host plugin reloads
   * (e.g. OpenCode plugin reconciliation) from killing live Kiro/Antigravity turns mid-flight.
   */
  const drainAll = async (): Promise<void> => {
    const idleIds: string[] = []
    for (const [id, session] of sessions) {
      if (session.activeTurn) {
        session.pendingClose = true
        clearIdleTimer(id)
      } else {
        idleIds.push(id)
      }
    }
    await Promise.all(idleIds.map((id) => closeSession(id)))
  }

  return { runTurn, listSessions, closeSession, closeAll, drainAll }
}
