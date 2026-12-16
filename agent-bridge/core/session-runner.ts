import type { AcpClient } from './acp-client.ts'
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
  ProviderId,
  RecordedToolCall,
  SessionSummary,
  TurnEvent,
  TurnRequest,
  TurnResult,
} from './types.ts'

export interface ManagedSession {
  bridgeSessionId: string
  nativeSessionId: string
  provider: ProviderId
  cwd: string
  client: AcpClient
  configOptions: AcpConfigOption[]
  configUpdateCount: number
  model?: string
  agent?: string
  effort?: string
  permissionMode: PermissionMode
  sessionApproved: boolean
  createdAt: number
  lastUsedAt: number
  turns: number
  activeTurn?: ActiveTurnState
}

interface ActiveTurnState {
  text: string
  thoughts: string
  toolCalls: Map<string, RecordedToolCall>
  permissionMode: PermissionMode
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

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function extractChunkText(content: unknown): string {
  if (typeof content === 'string') return content
  const record = asRecord(content)
  if (!record) return ''
  if (typeof record.text === 'string') return record.text
  if (Array.isArray(content)) {
    return content.map((part) => extractChunkText(part)).join('')
  }
  return ''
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
    if (updated.length > 0) session.configOptions = updated
  }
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
      }
      return
    }

    const turn = session.activeTurn
    if (!turn) return

    if (kind === 'agent_message_chunk') {
      const text = extractChunkText(update.content)
      if (text) {
        turn.text += text
        turn.onEvent?.({ type: 'text', text })
      }
      return
    }

    if (kind === 'agent_thought_chunk') {
      const text = extractChunkText(update.content)
      if (text) {
        turn.thoughts += text
        turn.onEvent?.({ type: 'thought', text })
      }
      return
    }

    if (kind === 'tool_call' || kind === 'tool_call_update') {
      const toolCallId = typeof update.toolCallId === 'string' ? update.toolCallId : `call-${turn.toolCalls.size + 1}`
      const existing = turn.toolCalls.get(toolCallId)
      const title =
        (typeof update.title === 'string' && update.title.trim()) ||
        existing?.title ||
        (typeof update.kind === 'string' ? update.kind : 'Tool call')
      const toolKind = (typeof update.kind === 'string' && update.kind) || existing?.kind
      const status = (typeof update.status === 'string' && update.status) || existing?.status
      const recorded: RecordedToolCall = {
        id: toolCallId,
        title,
        ...(toolKind ? { kind: toolKind } : {}),
        ...(status ? { status } : {}),
      }
      turn.toolCalls.set(toolCallId, recorded)
      turn.onEvent?.({
        type: 'tool_call',
        toolCallId,
        title,
        ...(toolKind ? { kind: toolKind } : {}),
        ...(status ? { status } : {}),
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
    })

    if (disposition === 'allow' || disposition === 'deny') {
      return toAcpPermissionResult(pickPermissionDecision(disposition, prompt))
    }

    const askHost = session.activeTurn?.onPermission
    if (!askHost) {
      // Fail closed when no interactive handler is attached.
      return toAcpPermissionResult(pickPermissionDecision('deny', prompt))
    }

    const decision = await askHost(prompt)
    if (decision.outcome === 'selected' && decision.rememberForSession && !prompt.isUserQuestion) {
      session.sessionApproved = true
    }
    return toAcpPermissionResult(decision)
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
        throw new Error(`Unsupported ACP client request: ${method}`)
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
      onEvent: request.onEvent,
      onPermission: request.onPermission,
    }
    session.activeTurn = turn

    let aborted = false
    const onAbort = () => {
      aborted = true
      void session.client.notify('session/cancel', { sessionId: session.nativeSessionId }).catch(() => undefined)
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
      const reply = await session.client.request(
        'session/prompt',
        {
          sessionId: session.nativeSessionId,
          prompt: [{ type: 'text', text: request.prompt }],
        },
        options.promptTimeoutMs,
      )
      if (reply.error) {
        throw new Error(`${options.provider} answered "${reply.error.message}" (code ${reply.error.code}).`)
      }
      const result = asRecord(reply.result)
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
      }
    } catch (error) {
      if (session.client.isClosed()) {
        sessions.delete(session.bridgeSessionId)
      }
      throw error
    } finally {
      request.signal?.removeEventListener('abort', onAbort)
      session.activeTurn = undefined
      if (sessions.has(session.bridgeSessionId)) {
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

  return { runTurn, listSessions, closeSession, closeAll }
}
