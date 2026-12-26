import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { formatSeconds, readLines, startAcpClient, terminateChild, type AcpClient, type JsonRpcError } from '../acp-client.ts'
import { evaluatePermissionPolicy, type RawPermissionRequest } from '../permissions.ts'
import { normalizeAcpPath } from '../tool-normalize.ts'
import type {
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
const ANSI_ESCAPE = /\u001b(?:\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\[[0-9;?]*[ -/]*[@-~])/gu

const DEFAULT_WAITS = {
  probe: 20_000,
  reply: 30_000,
  loginStart: 30_000,
  loginFinish: 300_000,
  prompt: 1_800_000,
  idle: 60 * 60_000,
}

export interface CodexLoginOptions {
  deviceAuth?: boolean
}

export interface CodexLoginFlow {
  url?: string
  userCode?: string
  instructions: string
  wait: Promise<{ ok: boolean; error?: string }>
}

export interface CodexProviderOptions {
  /** Override the `codex` binary (or `[node, script]` in tests). Default: `codex` from PATH. */
  command?: string | readonly string[]
  env?: NodeJS.ProcessEnv
  clientInfo?: { name: string; version: string }
  waits?: Partial<typeof DEFAULT_WAITS>
}

export interface CodexProvider {
  readonly id: 'codex'
  status(): Promise<ProviderStatus>
  loginStart(options?: CodexLoginOptions): Promise<CodexLoginFlow>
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

interface ActiveCodexTurn {
  turnId?: string
  text: string
  thoughts: string
  streamedMessageItems: Set<string>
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

interface CodexSession {
  bridgeSessionId: string
  nativeThreadId: string
  cwd: string
  client: AcpClient
  model?: string
  effort?: string
  permissionMode: PermissionMode
  sessionApproved: boolean
  createdAt: number
  lastUsedAt: number
  turns: number
  pendingClose?: boolean
  activeTurn?: ActiveCodexTurn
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

/**
 * Unmodified `codex app-server` launch args (matches T3 Code's `effect-codex-app-server`).
 * Never passes `--config` overrides that strip the user's `~/.codex/config.toml`, `codex-shim`,
 * or `larp` model providers and catalogs.
 */
export function buildCodexAppServerArgs(): string[] {
  return ['app-server']
}

/**
 * Maps our permission modes onto Codex App Server `approvalPolicy`, thread `sandbox`,
 * and turn `sandboxPolicy` (matching T3 Code's `CodexAdapter.ts`).
 */
export function codexTurnPermissionsFor(
  mode: PermissionMode,
  delegateHostPermissions = false,
): {
  approvalPolicy: 'untrusted' | 'on-request' | 'never'
  sandbox: 'read-only' | 'workspace-write' | 'danger-full-access'
  sandboxPolicy: { type: 'readOnly' | 'workspaceWrite' | 'dangerFullAccess' }
} {
  switch (mode) {
    case 'read-only':
      return {
        approvalPolicy: 'never',
        sandbox: 'read-only',
        sandboxPolicy: { type: 'readOnly' },
      }
    case 'supervised':
      return {
        approvalPolicy: 'untrusted',
        sandbox: 'workspace-write',
        sandboxPolicy: { type: 'workspaceWrite' },
      }
    case 'auto-edits':
      return {
        approvalPolicy: 'on-request',
        sandbox: 'workspace-write',
        sandboxPolicy: { type: 'workspaceWrite' },
      }
    case 'full-access':
      return {
        approvalPolicy: 'never',
        sandbox: 'danger-full-access',
        sandboxPolicy: { type: 'dangerFullAccess' },
      }
    case 'host':
      return {
        approvalPolicy: delegateHostPermissions ? 'on-request' : 'never',
        sandbox: 'danger-full-access',
        sandboxPolicy: { type: 'dangerFullAccess' },
      }
  }
}

/**
 * Parses `account/read` + `config/read` from `codex app-server`.
 * Supports both OpenAI/ChatGPT logins AND custom local providers like `codex-shim` / `larp`
 * where `requiresOpenaiAuth === false`.
 */
export function parseCodexAccount(
  accountResult: unknown,
  configResult?: unknown,
): { signedIn: boolean; account?: string; activeModel?: string; modelCatalogPath?: string } {
  const rec = asRecord(accountResult)
  const cfgRoot = asRecord(configResult)
  const cfg = asRecord(cfgRoot?.config) ?? cfgRoot
  const activeModel = typeof cfg?.model === 'string' && cfg.model.trim() ? cfg.model.trim() : undefined
  const modelProvider =
    typeof cfg?.model_provider === 'string' && cfg.model_provider.trim() ? cfg.model_provider.trim() : undefined
  const modelCatalogPath =
    typeof cfg?.model_catalog_json === 'string' && cfg.model_catalog_json.trim()
      ? cfg.model_catalog_json.trim()
      : undefined

  const account = asRecord(rec?.account)
  if (account) {
    const email = typeof account.email === 'string' && account.email.trim() ? account.email.trim() : undefined
    const plan = typeof account.planType === 'string' && account.planType.trim() ? account.planType.trim() : undefined
    const type = typeof account.type === 'string' && account.type.trim() ? account.type.trim() : undefined
    const label = email
      ? plan
        ? `${email} (${plan})`
        : email
      : [type, plan, modelProvider].filter(Boolean).join(' · ') || 'Codex account'
    return {
      signedIn: true,
      account: label,
      ...(activeModel ? { activeModel } : {}),
      ...(modelCatalogPath ? { modelCatalogPath } : {}),
    }
  }

  if (rec?.requiresOpenaiAuth === false) {
    return {
      signedIn: true,
      account: modelProvider ? `${modelProvider} (local config)` : 'Local Codex provider',
      ...(activeModel ? { activeModel } : {}),
      ...(modelCatalogPath ? { modelCatalogPath } : {}),
    }
  }

  return {
    signedIn: false,
    ...(activeModel ? { activeModel } : {}),
    ...(modelCatalogPath ? { modelCatalogPath } : {}),
  }
}

/** Reads optional `context_window` / `max_context_window` entries from `model_catalog_json` (e.g. `codex-shim`). */
function readCatalogContextMap(catalogPath: string | undefined): Map<string, number> {
  const map = new Map<string, number>()
  if (!catalogPath || !existsSync(catalogPath)) return map
  try {
    const parsed = JSON.parse(readFileSync(catalogPath, 'utf8')) as { models?: unknown }
    const list = Array.isArray(parsed?.models) ? parsed.models : []
    for (const raw of list) {
      const entry = asRecord(raw)
      const slug =
        (typeof entry?.slug === 'string' && entry.slug.trim()) ||
        (typeof entry?.id === 'string' && entry.id.trim()) ||
        (typeof entry?.model === 'string' && entry.model.trim()) ||
        ''
      if (!slug) continue
      const ctx = finiteNumber(entry?.context_window) ?? finiteNumber(entry?.contextWindow)
      if (ctx && ctx > 0) map.set(slug, ctx)
    }
  } catch {
    // Non-fatal: models still populate with default context window.
  }
  return map
}

/** Parses `model/list` entries from `codex app-server` (including `codex-shim` and `larp` custom models). */
export function parseCodexModelList(
  rawModels: readonly unknown[],
  options: {
    activeModel?: string
    catalogContext?: ReadonlyMap<string, number>
  } = {},
): { models: ModelOption[]; defaultModel?: string } {
  const models: ModelOption[] = []
  const seen = new Set<string>()
  let defaultModel: string | undefined

  for (const item of rawModels) {
    const entry = asRecord(item)
    if (!entry) continue
    const id =
      (typeof entry.model === 'string' && entry.model.trim()) ||
      (typeof entry.id === 'string' && entry.id.trim()) ||
      ''
    if (!id || seen.has(id)) continue
    seen.add(id)

    const name =
      (typeof entry.displayName === 'string' && entry.displayName.trim()) ||
      (typeof entry.display_name === 'string' && entry.display_name.trim()) ||
      id
    const description =
      typeof entry.description === 'string' && entry.description.trim() ? entry.description.trim() : undefined

    const rawEfforts = Array.isArray(entry.supportedReasoningEfforts)
      ? entry.supportedReasoningEfforts
      : Array.isArray(entry.supported_reasoning_levels)
        ? entry.supported_reasoning_levels
        : []
    const effortLevels: string[] = []
    for (const rawEffort of rawEfforts) {
      if (typeof rawEffort === 'string' && rawEffort.trim()) {
        effortLevels.push(rawEffort.trim())
        continue
      }
      const rec = asRecord(rawEffort)
      const val =
        (typeof rec?.reasoningEffort === 'string' && rec.reasoningEffort.trim()) ||
        (typeof rec?.effort === 'string' && rec.effort.trim()) ||
        ''
      if (val && !effortLevels.includes(val)) effortLevels.push(val)
    }

    const defaultEffort =
      (typeof entry.defaultReasoningEffort === 'string' && entry.defaultReasoningEffort.trim()) ||
      (typeof entry.default_reasoning_level === 'string' && entry.default_reasoning_level.trim()) ||
      (effortLevels.length > 0 ? effortLevels[0] : undefined)

    const contextWindow =
      finiteNumber(entry.contextWindow) ??
      finiteNumber(entry.context_window) ??
      options.catalogContext?.get(id)
    const maxOutputTokens = finiteNumber(entry.maxOutputTokens) ?? finiteNumber(entry.max_output_tokens)

    const modalities = Array.isArray(entry.inputModalities)
      ? entry.inputModalities
      : Array.isArray(entry.input_modalities)
        ? entry.input_modalities
        : []
    const supportsVision = modalities.some((m) => typeof m === 'string' && m.toLowerCase() === 'image')
    const isDefault = Boolean(
      (options.activeModel && id === options.activeModel) || (!options.activeModel && entry.isDefault === true),
    )
    if (isDefault) defaultModel = id

    models.push({
      id,
      name,
      ...(description ? { description } : {}),
      ...(isDefault ? { isDefault: true } : {}),
      ...(effortLevels.length > 0 ? { effortLevels } : {}),
      ...(defaultEffort ? { defaultEffort } : {}),
      ...(contextWindow && contextWindow > 0 ? { contextWindow } : {}),
      ...(maxOutputTokens && maxOutputTokens > 0 ? { maxOutputTokens } : {}),
      input: supportsVision ? (['text', 'image'] as const) : (['text'] as const),
    })
  }

  if (!defaultModel && models.length > 0) {
    defaultModel = options.activeModel && seen.has(options.activeModel) ? options.activeModel : models[0]!.id
  }
  return { models, ...(defaultModel ? { defaultModel } : {}) }
}

function extractCodexUsage(payload: unknown): TurnUsage | undefined {
  const root = asRecord(payload)
  const tokenUsage = asRecord(root?.tokenUsage) ?? root
  const block = asRecord(tokenUsage?.last) ?? asRecord(tokenUsage?.total) ?? tokenUsage
  if (!block) return undefined
  const inputTokens = finiteNumber(block.inputTokens) ?? finiteNumber(block.input_tokens)
  const outputTokens = finiteNumber(block.outputTokens) ?? finiteNumber(block.output_tokens)
  const cachedReadTokens = finiteNumber(block.cachedInputTokens) ?? finiteNumber(block.cached_input_tokens)
  const thoughtTokens = finiteNumber(block.reasoningOutputTokens) ?? finiteNumber(block.reasoning_output_tokens)
  const totalTokens = finiteNumber(block.totalTokens) ?? finiteNumber(block.total_tokens)
  if (
    inputTokens === undefined &&
    outputTokens === undefined &&
    cachedReadTokens === undefined &&
    thoughtTokens === undefined &&
    totalTokens === undefined
  ) {
    return undefined
  }
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cachedReadTokens !== undefined ? { cachedReadTokens } : {}),
    ...(thoughtTokens !== undefined ? { thoughtTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
  }
}

function normalizeCodexItemStatus(status: unknown, completed: boolean): 'in_progress' | 'completed' | 'failed' {
  const s = typeof status === 'string' ? status.toLowerCase() : ''
  if (s === 'failed' || s === 'error' || s === 'declined' || s === 'cancelled' || s === 'canceled') return 'failed'
  if (s === 'completed' || completed) return 'completed'
  return 'in_progress'
}

function mapCodexItemToToolCall(
  item: Record<string, unknown>,
  completed: boolean,
  existing?: RecordedToolCall,
): RecordedToolCall | undefined {
  const type = typeof item.type === 'string' ? item.type : ''
  const id = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : existing?.id ?? `codex-item-${Date.now()}`
  const status = normalizeCodexItemStatus(item.status, completed)

  if (type === 'commandExecution') {
    const command = typeof item.command === 'string' ? item.command.trim() : undefined
    const cwd = typeof item.cwd === 'string' && item.cwd.trim() ? normalizeAcpPath(item.cwd) : undefined
    const aggregated = typeof item.aggregatedOutput === 'string' ? item.aggregatedOutput.trim() : undefined
    const exitCode = finiteNumber(item.exitCode)
    const isError = status === 'failed' || (exitCode !== undefined && exitCode !== 0)
    const output = aggregated
      ? exitCode !== undefined && exitCode !== 0 && !/exit\s*code/i.test(aggregated)
        ? `${aggregated}\n\nExit code: ${exitCode}`.slice(0, MAX_TOOL_OUTPUT_CHARS)
        : aggregated.slice(0, MAX_TOOL_OUTPUT_CHARS)
      : existing?.output
    return {
      id,
      name: 'shell',
      title: command || existing?.title || 'Run command',
      kind: 'execute',
      status: isError && completed ? 'failed' : status,
      input: {
        ...(command ? { command } : {}),
        ...(cwd ? { workdir: cwd } : {}),
      },
      ...(output ? { output } : {}),
      ...(isError ? { isError: true } : {}),
    }
  }

  if (type === 'fileChange') {
    const rawChanges = Array.isArray(item.changes) ? item.changes : []
    const locations: string[] = []
    const diffs: ToolCallDiff[] = []
    for (const rawChange of rawChanges) {
      const change = asRecord(rawChange)
      const path = typeof change?.path === 'string' && change.path.trim() ? normalizeAcpPath(change.path) : undefined
      if (!path) continue
      locations.push(path)
      const diffText = typeof change?.diff === 'string' ? change.diff : undefined
      diffs.push({
        path,
        ...(diffText ? { newText: diffText } : {}),
      })
    }
    const diffSummary = diffs
      .map((d) => (d.newText ? `[diff: ${d.path}]\n${d.newText.slice(0, 4_000)}` : `[diff: ${d.path}]`))
      .join('\n')
      .slice(0, MAX_TOOL_OUTPUT_CHARS)
    const output = diffSummary || existing?.output
    return {
      id,
      name: 'edit',
      title: locations.length === 1 ? `Edit ${locations[0]}` : locations.length > 1 ? `Edit ${locations.length} files` : existing?.title || 'Edit files',
      kind: 'edit',
      status,
      ...(locations.length === 1 ? { input: { path: locations[0] } } : locations.length > 1 ? { input: { paths: locations } } : existing?.input ? { input: existing.input } : {}),
      ...(locations.length > 0 ? { locations } : existing?.locations ? { locations: existing.locations } : {}),
      ...(diffs.length > 0 ? { diffs } : existing?.diffs ? { diffs: existing.diffs } : {}),
      ...(output ? { output } : {}),
      ...(status === 'failed' ? { isError: true } : {}),
    }
  }

  if (type === 'mcpToolCall') {
    const server = typeof item.server === 'string' ? item.server.trim() : ''
    const tool = typeof item.tool === 'string' ? item.tool.trim() : 'mcp_tool'
    const input = asRecord(item.arguments) ?? existing?.input
    const resultRec = asRecord(item.result)
    const errRec = asRecord(item.error)
    let output = existing?.output
    if (errRec && typeof errRec.message === 'string') {
      output = errRec.message.slice(0, MAX_TOOL_OUTPUT_CHARS)
    } else if (resultRec) {
      const content = Array.isArray(resultRec.content) ? resultRec.content : []
      const textParts = content
        .map((part) => {
          const rec = asRecord(part)
          return typeof rec?.text === 'string' ? rec.text : ''
        })
        .filter(Boolean)
      if (textParts.length > 0) output = textParts.join('\n').slice(0, MAX_TOOL_OUTPUT_CHARS)
    }
    return {
      id,
      name: server ? `${server}.${tool}` : tool,
      title: server ? `${server}.${tool}` : tool,
      kind: 'other',
      status,
      ...(input ? { input } : {}),
      ...(output ? { output } : {}),
      ...(status === 'failed' || Boolean(errRec) ? { isError: true } : {}),
    }
  }

  if (type === 'webSearch') {
    const query = typeof item.query === 'string' ? item.query.trim() : ''
    return {
      id,
      name: 'websearch',
      title: query ? `Web search: ${query}` : 'Web search',
      kind: 'search',
      status,
      ...(query ? { input: { query } } : {}),
      ...(status === 'failed' ? { isError: true } : {}),
    }
  }

  return undefined
}

export function createCodexProvider(options: CodexProviderOptions = {}): CodexProvider {
  const waits = { ...DEFAULT_WAITS, ...options.waits }
  const env = options.env ?? process.env
  const clientInfo = options.clientInfo ?? { name: 'claude-mods-agent-bridge', version: '0.3.4' }
  const [program = 'codex', ...prefix] =
    typeof options.command === 'string' ? [options.command] : (options.command ?? [])

  const sessions = new Map<string, CodexSession>()
  const idleTimers = new Map<string, NodeJS.Timeout>()
  let sequence = 1
  let loginChild: ChildProcessWithoutNullStreams | undefined

  const missingError = () =>
    new Error(`\`${program}\` is not on PATH. Install OpenAI Codex CLI from https://developers.openai.com/codex/cli, then try again.`)

  const explainRpc = (error: JsonRpcError) => `codex answered "${error.message}" (code ${error.code}).`

  const clearIdleTimer = (id: string) => {
    const timer = idleTimers.get(id)
    if (timer) {
      clearTimeout(timer)
      idleTimers.delete(id)
    }
  }

  const closeSession = async (bridgeSessionId: string): Promise<boolean> => {
    clearIdleTimer(bridgeSessionId)
    const session = sessions.get(bridgeSessionId)
    if (!session) return false
    sessions.delete(bridgeSessionId)
    if (!session.client.isClosed()) {
      await session.client.close()
    }
    return true
  }

  const touchIdleTimer = (bridgeSessionId: string) => {
    clearIdleTimer(bridgeSessionId)
    if (waits.idle <= 0) return
    const timer = setTimeout(() => {
      void closeSession(bridgeSessionId)
    }, waits.idle)
    timer.unref()
    idleTimers.set(bridgeSessionId, timer)
  }

  const resetLogin = async (): Promise<void> => {
    const current = loginChild
    loginChild = undefined
    if (current) await terminateChild(current)
  }

  const openAndInitialize = async (input: {
    cwd: string
    onNotification?: (method: string, params: unknown) => void
    onRequest?: (method: string, params: unknown) => Promise<unknown>
  }): Promise<{ client: AcpClient }> => {
    const client = await startAcpClient(program, [...prefix, ...buildCodexAppServerArgs()], {
      cwd: input.cwd,
      env,
      onNotification: input.onNotification,
      onRequest: input.onRequest,
    })
    try {
      const initialized = await client.request(
        'initialize',
        {
          clientInfo: { name: clientInfo.name, title: 'Agent Bridge', version: clientInfo.version },
          capabilities: { experimentalApi: true },
        },
        waits.reply,
      )
      if (initialized.error) {
        throw new Error(explainRpc(initialized.error))
      }
      await client.notify('initialized', undefined)
      return { client }
    } catch (error) {
      await client.close()
      throw error
    }
  }

  const emitTurnEvent = (turn: ActiveCodexTurn, event: TurnEvent) => {
    try {
      turn.onEvent?.(event)
    } catch {
      // Never break an active Codex session if a host UI listener throws.
    }
  }

  const handleNotification = (session: CodexSession, method: string, params: unknown) => {
    const turn = session.activeTurn
    if (!turn) return
    const payload = asRecord(params)
    if (!payload) return
    if (typeof payload.threadId === 'string' && payload.threadId !== session.nativeThreadId) return
    turn.touchActivity?.()

    if (method === 'turn/started') {
      const turnRec = asRecord(payload.turn)
      if (typeof turnRec?.id === 'string' && turnRec.id) {
        turn.turnId = turnRec.id
      }
      return
    }

    if (method === 'item/agentMessage/delta') {
      const delta = typeof payload.delta === 'string' ? payload.delta : ''
      if (delta) {
        if (typeof payload.itemId === 'string') turn.streamedMessageItems.add(payload.itemId)
        turn.text += delta
        emitTurnEvent(turn, { type: 'text', text: delta })
      }
      return
    }

    if (method === 'item/reasoning/summaryTextDelta' || method === 'item/reasoning/textDelta') {
      const delta = typeof payload.delta === 'string' ? payload.delta : ''
      if (delta) {
        turn.thoughts += delta
        emitTurnEvent(turn, { type: 'thought', text: delta })
      }
      return
    }

    if (method === 'item/reasoning/summaryPartAdded') {
      if (turn.thoughts && !turn.thoughts.endsWith('\n')) {
        turn.thoughts += '\n'
        emitTurnEvent(turn, { type: 'thought', text: '\n' })
      }
      return
    }

    if (method === 'turn/plan/updated') {
      const rawPlan = Array.isArray(payload.plan) ? payload.plan : []
      const entries: PlanEntry[] = []
      for (const rawEntry of rawPlan) {
        const entry = asRecord(rawEntry)
        const content =
          (typeof entry?.step === 'string' && entry.step.trim()) ||
          (typeof entry?.content === 'string' && entry.content.trim()) ||
          ''
        if (!content) continue
        const status = typeof entry?.status === 'string' && entry.status.trim() ? entry.status.trim() : 'pending'
        entries.push({ content, status })
      }
      if (entries.length > 0) emitTurnEvent(turn, { type: 'plan', entries })
      return
    }

    if (method === 'item/commandExecution/outputDelta' || method === 'item/fileChange/outputDelta') {
      const itemId = typeof payload.itemId === 'string' ? payload.itemId : ''
      const delta = typeof payload.delta === 'string' ? payload.delta : ''
      if (!itemId || !delta) return
      const existing = turn.toolCalls.get(itemId)
      if (!existing) return
      const nextOutput = `${existing.output ?? ''}${delta}`.slice(-MAX_TOOL_OUTPUT_CHARS)
      const updated: RecordedToolCall = { ...existing, output: nextOutput }
      turn.toolCalls.set(itemId, updated)
      emitTurnEvent(turn, {
        type: 'tool_call',
        toolCallId: updated.id,
        ...(updated.name ? { name: updated.name } : {}),
        title: updated.title,
        ...(updated.kind ? { kind: updated.kind } : {}),
        ...(updated.status ? { status: updated.status } : {}),
        ...(updated.input ? { input: updated.input } : {}),
        ...(updated.output ? { output: updated.output } : {}),
        ...(updated.locations ? { locations: updated.locations } : {}),
        ...(updated.diffs ? { diffs: updated.diffs } : {}),
        ...(updated.isError ? { isError: true } : {}),
      })
      return
    }

    if (method === 'item/started' || method === 'item/completed') {
      const item = asRecord(payload.item)
      if (!item) return
      const completed = method === 'item/completed'
      if (item.type === 'agentMessage' && completed) {
        const itemId = typeof item.id === 'string' ? item.id : ''
        const text = typeof item.text === 'string' ? item.text : ''
        if (text && (!itemId || !turn.streamedMessageItems.has(itemId))) {
          turn.text += text
          emitTurnEvent(turn, { type: 'text', text })
        }
        return
      }
      const existing = typeof item.id === 'string' ? turn.toolCalls.get(item.id) : undefined
      const mapped = mapCodexItemToToolCall(item, completed, existing)
      if (!mapped) return
      turn.toolCalls.set(mapped.id, mapped)
      emitTurnEvent(turn, {
        type: 'tool_call',
        toolCallId: mapped.id,
        ...(mapped.name ? { name: mapped.name } : {}),
        title: mapped.title,
        ...(mapped.kind ? { kind: mapped.kind } : {}),
        ...(mapped.status ? { status: mapped.status } : {}),
        ...(mapped.input ? { input: mapped.input } : {}),
        ...(mapped.output ? { output: mapped.output } : {}),
        ...(mapped.locations ? { locations: mapped.locations } : {}),
        ...(mapped.diffs ? { diffs: mapped.diffs } : {}),
        ...(mapped.isError ? { isError: true } : {}),
      })
      return
    }

    if (method === 'thread/tokenUsage/updated') {
      const usage = extractCodexUsage(payload)
      if (usage) {
        turn.usage = { ...turn.usage, ...usage }
        emitTurnEvent(turn, { type: 'usage', usage: turn.usage })
      }
      return
    }

    if (method === 'turn/completed') {
      const turnRec = asRecord(payload.turn)
      const status = typeof turnRec?.status === 'string' ? turnRec.status.toLowerCase() : 'completed'
      const errRec = asRecord(turnRec?.error)
      const errMsg = typeof errRec?.message === 'string' && errRec.message.trim() ? errRec.message.trim() : undefined
      if (status === 'failed') {
        turn.reject(new Error(`Codex: ${errMsg ?? 'Turn failed.'}`))
        return
      }
      const stopReason = status === 'interrupted' ? 'cancelled' : 'end_turn'
      session.turns += 1
      session.lastUsedAt = Date.now()
      turn.resolve({
        provider: 'codex',
        sessionId: session.bridgeSessionId,
        text: turn.text.trim(),
        thoughts: turn.thoughts.trim(),
        stopReason,
        ...(session.model ? { model: session.model } : {}),
        ...(session.effort ? { effort: session.effort } : {}),
        permissionMode: session.permissionMode,
        toolCalls: [...turn.toolCalls.values()],
        ...(turn.usage ? { usage: turn.usage } : {}),
      })
    }
  }

  const handleServerRequest = async (session: CodexSession, method: string, params: unknown): Promise<unknown> => {
    const payload = asRecord(params) ?? {}
    const turn = session.activeTurn
    turn?.touchActivity?.()
    const activeMode = turn?.permissionMode ?? session.permissionMode

    if (
      method === 'item/commandExecution/requestApproval' ||
      method === 'item/fileChange/requestApproval' ||
      method === 'execCommandApproval' ||
      method === 'applyPatchApproval'
    ) {
      const isCommand = method === 'item/commandExecution/requestApproval' || method === 'execCommandApproval'
      const command =
        typeof payload.command === 'string'
          ? payload.command
          : Array.isArray(payload.command)
            ? payload.command.map(String).join(' ')
            : undefined
      const reason = typeof payload.reason === 'string' && payload.reason.trim() ? payload.reason.trim() : undefined
      const files: string[] = []
      if (typeof payload.grantRoot === 'string' && payload.grantRoot.trim()) {
        files.push(normalizeAcpPath(payload.grantRoot))
      }
      const fileChanges = asRecord(payload.fileChanges)
      if (fileChanges) {
        for (const p of Object.keys(fileChanges)) files.push(normalizeAcpPath(p))
      }

      const raw: RawPermissionRequest = {
        sessionId: session.bridgeSessionId,
        toolCall: {
          title: isCommand ? (command ? `Run command: ${command}` : 'Run command') : 'Apply file changes',
          kind: isCommand ? 'execute' : 'edit',
          ...(files.length > 0 ? { locations: files.map((p) => ({ path: p })) } : {}),
        },
        ...(command ? { subject: { type: 'command', command } } : {}),
      }
      const prompt: PermissionPrompt = {
        provider: 'codex',
        sessionId: session.bridgeSessionId,
        kind: isCommand ? 'execute' : 'edit',
        title: isCommand ? 'Run command' : 'Apply file changes',
        ...(reason || command || files.length > 0 ? { detail: reason ?? command ?? files.join(', ') } : {}),
        ...(files.length > 0 ? { files } : {}),
        ...(command ? { command } : {}),
        isUserQuestion: false,
        isTurnReview: false,
        options: [
          { optionId: 'accept', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'decline', name: 'Deny', kind: 'reject_once' },
        ],
      }

      const disposition = evaluatePermissionPolicy({
        mode: activeMode,
        cwd: session.cwd,
        prompt,
        raw,
        sessionApproved: session.sessionApproved,
        delegateHostPermissions: turn?.delegateHostPermissions,
      })

      let decision: 'accept' | 'acceptForSession' | 'decline' | 'cancel' = 'decline'
      if (disposition === 'allow') {
        decision = 'accept'
      } else if (disposition === 'deny') {
        decision = 'decline'
      } else if (turn?.onPermission) {
        try {
          const picked = await turn.onPermission(prompt)
          if (picked.outcome === 'selected' && picked.optionId === 'accept') {
            if (picked.rememberForSession) {
              session.sessionApproved = true
              decision = 'acceptForSession'
            } else {
              decision = 'accept'
            }
          } else if (picked.outcome === 'cancelled') {
            decision = 'cancel'
          }
        } catch {
          decision = 'cancel'
        }
      }

      if (method === 'execCommandApproval' || method === 'applyPatchApproval') {
        return {
          decision:
            decision === 'acceptForSession'
              ? 'approved_for_session'
              : decision === 'accept'
                ? 'approved'
                : decision === 'cancel'
                  ? 'abort'
                  : 'denied',
        }
      }
      return { decision }
    }

    if (method === 'item/permissions/requestApproval') {
      const reason = typeof payload.reason === 'string' && payload.reason.trim() ? payload.reason.trim() : 'Additional permissions'
      const raw: RawPermissionRequest = {
        sessionId: session.bridgeSessionId,
        toolCall: { title: reason, kind: 'other' },
      }
      const prompt: PermissionPrompt = {
        provider: 'codex',
        sessionId: session.bridgeSessionId,
        kind: 'other',
        title: 'Grant Codex permissions',
        detail: reason,
        isUserQuestion: false,
        isTurnReview: false,
        options: [
          { optionId: 'accept', name: 'Allow', kind: 'allow_once' },
          { optionId: 'decline', name: 'Deny', kind: 'reject_once' },
        ],
      }
      const disposition = evaluatePermissionPolicy({
        mode: activeMode,
        cwd: session.cwd,
        prompt,
        raw,
        sessionApproved: session.sessionApproved,
        delegateHostPermissions: turn?.delegateHostPermissions,
      })
      let granted = disposition === 'allow'
      let scope: 'turn' | 'session' = 'turn'
      if (disposition === 'ask' && turn?.onPermission) {
        try {
          const picked = await turn.onPermission(prompt)
          granted = picked.outcome === 'selected' && picked.optionId === 'accept'
          if (granted && picked.outcome === 'selected' && picked.rememberForSession) {
            session.sessionApproved = true
            scope = 'session'
          }
        } catch {
          granted = false
        }
      }
      return { permissions: granted ? (payload.permissions ?? {}) : {}, scope }
    }

    if (method === 'item/tool/requestUserInput') {
      const questions = Array.isArray(payload.questions) ? payload.questions : []
      const answers: Record<string, { answers: string[] }> = {}
      for (const rawQ of questions) {
        const q = asRecord(rawQ)
        const qid = typeof q?.id === 'string' ? q.id : ''
        if (!qid) continue
        const qText = typeof q?.question === 'string' ? q.question : 'Codex question'
        const rawOpts = Array.isArray(q?.options) ? q.options : []
        const options = rawOpts
          .map((opt) => {
            const rec = asRecord(opt)
            const label = typeof rec?.label === 'string' ? rec.label.trim() : ''
            return label ? { optionId: label, name: label, kind: 'other' } : undefined
          })
          .filter((entry): entry is { optionId: string; name: string; kind: string } => Boolean(entry))

        if (turn?.onPermission && options.length > 0) {
          try {
            const picked = await turn.onPermission({
              provider: 'codex',
              sessionId: session.bridgeSessionId,
              kind: 'other',
              title: typeof q?.header === 'string' && q.header.trim() ? q.header.trim() : 'Codex question',
              detail: qText,
              isUserQuestion: true,
              isTurnReview: false,
              options,
            })
            if (picked.outcome === 'selected') {
              answers[qid] = { answers: [picked.optionId] }
            }
          } catch {
            // Leave unanswered if cancelled/failed.
          }
        }
      }
      return { answers }
    }

    throw new Error(`Unsupported Codex server request: ${method}`)
  }

  const getOrCreateSession = async (request: TurnRequest): Promise<CodexSession> => {
    const desiredMode = request.permissionMode ?? 'host'
    if (request.sessionId) {
      const existing = sessions.get(request.sessionId)
      if (existing && !existing.client.isClosed()) {
        existing.permissionMode = desiredMode
        return existing
      }
      if (existing) sessions.delete(request.sessionId)
      throw new Error(`Session "${request.sessionId}" is not active. Omit sessionId to start a new session.`)
    }

    const bridgeSessionId = `codex-${sequence++}`
    let created: CodexSession | undefined
    const pendingNotifications: { method: string; params: unknown }[] = []

    const { client } = await openAndInitialize({
      cwd: request.cwd,
      onNotification: (method, params) => {
        if (created) handleNotification(created, method, params)
        else pendingNotifications.push({ method, params })
      },
      onRequest: async (method, params) => {
        if (!created) throw new Error(`Codex request arrived before session initialized: ${method}`)
        return handleServerRequest(created, method, params)
      },
    })

    try {
      const perms = codexTurnPermissionsFor(desiredMode, Boolean(request.delegateHostPermissions))
      const startParams: Record<string, unknown> = {
        cwd: request.cwd,
        approvalPolicy: perms.approvalPolicy,
        sandbox: perms.sandbox,
      }
      if (request.model && request.model !== 'default') startParams.model = request.model
      const started = await client.request('thread/start', startParams, waits.reply)
      if (started.error) {
        throw new Error(explainRpc(started.error))
      }
      const res = asRecord(started.result)
      const threadRec = asRecord(res?.thread)
      const threadId =
        (typeof threadRec?.id === 'string' && threadRec.id) ||
        (typeof res?.threadId === 'string' && res.threadId) ||
        ''
      if (!threadId) {
        throw new Error('codex app-server did not return a thread id from thread/start.')
      }

      const now = Date.now()
      created = {
        bridgeSessionId,
        nativeThreadId: threadId,
        cwd: request.cwd,
        client,
        ...(request.model && request.model !== 'default'
          ? { model: request.model }
          : typeof res?.model === 'string' && res.model
            ? { model: res.model }
            : {}),
        ...(request.effort
          ? { effort: request.effort }
          : typeof res?.reasoningEffort === 'string' && res.reasoningEffort
            ? { effort: res.reasoningEffort }
            : {}),
        permissionMode: desiredMode,
        sessionApproved: false,
        createdAt: now,
        lastUsedAt: now,
        turns: 0,
      }
      sessions.set(bridgeSessionId, created)
      for (const queued of pendingNotifications) {
        handleNotification(created, queued.method, queued.params)
      }
      return created
    } catch (error) {
      await client.close()
      throw error
    }
  }

  return {
    id: 'codex',
    resetLogin,

    async status(): Promise<ProviderStatus> {
      const base: ProviderStatus = {
        provider: 'codex',
        installed: true,
        signedIn: false,
      }

      let version: string | undefined
      try {
        const versionOutput = await runCliCollect(program, [...prefix, '--version'], env, waits.probe)
        version = parseVersion(`${versionOutput.stdout} ${versionOutput.stderr}`)
        if (versionOutput.code !== 0) {
          return { ...base, ...(version ? { version } : {}), issue: 'codex is installed but failed to run `--version`.' }
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          return { ...base, installed: false, issue: missingError().message }
        }
        return { ...base, issue: (error as Error).message }
      }

      let client: AcpClient
      try {
        client = (await openAndInitialize({ cwd: process.cwd() })).client
      } catch (error) {
        return { ...base, ...(version ? { version } : {}), issue: (error as Error).message }
      }

      try {
        const [accountReply, configReply] = await Promise.all([
          client.request('account/read', { refreshToken: false }, waits.probe).catch(() => undefined),
          client.request('config/read', { includeLayers: false }, waits.probe).catch(() => undefined),
        ])
        const accountInfo = parseCodexAccount(accountReply?.result, configReply?.result)
        if (!accountInfo.signedIn) {
          return {
            ...base,
            ...(version ? { version } : {}),
            issue: 'Codex CLI is installed but not signed in. Run `/codex-login` or `codex login`.',
          }
        }

        const rawModels: unknown[] = []
        let cursor: string | undefined
        for (let page = 0; page < 10; page += 1) {
          const listReply = await client
            .request(
              'model/list',
              { includeHidden: false, ...(cursor ? { cursor } : {}) },
              waits.probe,
            )
            .catch(() => undefined)
          const res = asRecord(listReply?.result)
          const items = Array.isArray(res?.data) ? res.data : Array.isArray(res?.models) ? res.models : []
          rawModels.push(...items)
          const nextCursor = typeof res?.nextCursor === 'string' && res.nextCursor.trim() ? res.nextCursor.trim() : undefined
          if (!nextCursor) break
          cursor = nextCursor
        }

        const catalogContext = readCatalogContextMap(accountInfo.modelCatalogPath)
        const modelInfo = parseCodexModelList(rawModels, {
          activeModel: accountInfo.activeModel,
          catalogContext,
        })

        return {
          provider: 'codex',
          installed: true,
          ...(version ? { version } : {}),
          signedIn: true,
          ...(accountInfo.account ? { account: accountInfo.account } : {}),
          ...(modelInfo.models.length > 0 ? { models: modelInfo.models } : {}),
          ...(modelInfo.defaultModel ? { defaultModel: modelInfo.defaultModel } : {}),
        }
      } finally {
        await client.close()
      }
    },

    async loginStart(loginOptions: CodexLoginOptions = {}): Promise<CodexLoginFlow> {
      await resetLogin()
      const args = [...prefix, 'login', ...(loginOptions.deviceAuth ? ['--device-auth'] : [])]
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
      let foundCode: string | undefined
      const exitPromise = new Promise<number | null>((resolve) => {
        child.once('exit', (code) => {
          if (loginChild === child) loginChild = undefined
          resolve(code)
        })
      })

      const parseLine = (rawLine: string) => {
        const line = rawLine.replace(ANSI_ESCAPE, '').trim()
        if (!line) return
        lines.push(line)
        if (!foundUrl) {
          const urlMatch = /https:\/\/[^\s)]+/.exec(line)?.[0]
          if (urlMatch) foundUrl = urlMatch.replace(/[.,;]+$/, '')
        }
        if (!foundCode) {
          const codeMatch =
            /(?:code|enter)\s*[:=]\s*([A-Z0-9]{4,}(?:-[A-Z0-9]{4,})*)/i.exec(line)?.[1] ??
            /\b([A-Z0-9]{4}-[A-Z0-9]{5})\b/.exec(line)?.[1]
          if (codeMatch) foundCode = codeMatch
        }
      }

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
          parseLine(line)
          if (foundUrl && (!loginOptions.deviceAuth || foundCode)) done()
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
            error: `codex login did not finish within ${Math.round(waits.loginFinish / 60_000)} minutes.`,
          }
        }
        if (outcome === 0) return { ok: true }
        const reason = lines.at(-1)
        return {
          ok: false,
          error: reason ? `codex: ${reason}` : `codex login exited with code ${String(outcome)}.`,
        }
      })()

      const instructions = foundUrl
        ? foundCode
          ? `Open ${foundUrl} and enter code ${foundCode} to finish signing in to Codex.`
          : `Open ${foundUrl} to finish signing in to Codex.`
        : lines.length > 0
          ? lines.join('\n')
          : 'Complete Codex sign-in in your browser, or run `codex login` in a terminal.'

      return {
        ...(foundUrl ? { url: foundUrl } : {}),
        ...(foundCode ? { userCode: foundCode } : {}),
        instructions,
        wait,
      }
    },

    async logout(): Promise<{ ok: boolean; error?: string }> {
      await Promise.all([resetLogin(), Promise.all([...sessions.keys()].map((id) => closeSession(id)))])
      try {
        const result = await runCliCollect(program, [...prefix, 'logout'], env, waits.probe)
        if (result.code === 0) return { ok: true }
        const detail = `${result.stderr} ${result.stdout}`.trim()
        return { ok: false, error: detail || `codex logout exited with code ${String(result.code)}.` }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          return { ok: false, error: missingError().message }
        }
        return { ok: false, error: (error as Error).message }
      }
    },

    async runTurn(request: TurnRequest): Promise<TurnResult> {
      if (!request.prompt.trim()) throw new Error('Prompt must not be empty.')
      const session = await getOrCreateSession(request)
      if (session.activeTurn) {
        throw new Error(`Session "${session.bridgeSessionId}" is already running a turn.`)
      }

      clearIdleTimer(session.bridgeSessionId)
      const permissionMode = request.permissionMode ?? session.permissionMode
      session.permissionMode = permissionMode
      if (request.model && request.model !== 'default') session.model = request.model
      if (request.effort) session.effort = request.effort

      let aborted = false
      const sendInterrupt = () => {
        const turnId = session.activeTurn?.turnId
        if (!turnId || session.client.isClosed()) return
        void session.client
          .request('turn/interrupt', { threadId: session.nativeThreadId, turnId }, Math.min(5_000, waits.reply))
          .catch(() => undefined)
      }
      const onAbort = () => {
        aborted = true
        sendInterrupt()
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
          let settled = false
          const finishResolve = (result: TurnResult) => {
            if (settled) return
            settled = true
            resolve(result)
          }
          const finishReject = (error: Error) => {
            if (settled) return
            settled = true
            reject(error)
          }

          const armStallTimer = () => {
            if (turnTimer) clearTimeout(turnTimer)
            turnTimer = setTimeout(() => {
              onAbort()
              finishReject(new Error(`Codex turn received no activity for ${formatSeconds(waits.prompt)}`))
            }, waits.prompt)
            turnTimer.unref()
          }
          armStallTimer()
          const hardCap = Math.max(waits.prompt * 4, 2 * 60 * 60_000)
          maxTimer = setTimeout(() => {
            onAbort()
            finishReject(new Error(`Codex turn exceeded maximum duration of ${formatSeconds(hardCap)}`))
          }, hardCap)
          maxTimer.unref()

          session.activeTurn = {
            text: '',
            thoughts: '',
            streamedMessageItems: new Set(),
            toolCalls: new Map(),
            permissionMode,
            ...(request.delegateHostPermissions ? { delegateHostPermissions: true } : {}),
            onEvent: request.onEvent,
            onPermission: request.onPermission,
            touchActivity: armStallTimer,
            resolve: finishResolve,
            reject: finishReject,
          }

          const inputItems: Record<string, unknown>[] = [{ type: 'text', text: request.prompt }]
          for (const image of request.images ?? []) {
            if (!image.data || !image.mimeType) continue
            inputItems.push({
              type: 'image',
              url: `data:${image.mimeType};base64,${image.data}`,
            })
          }

          const perms = codexTurnPermissionsFor(permissionMode, Boolean(request.delegateHostPermissions))
          const turnStartParams: Record<string, unknown> = {
            threadId: session.nativeThreadId,
            input: inputItems,
            cwd: session.cwd,
            approvalPolicy: perms.approvalPolicy,
            sandboxPolicy: perms.sandboxPolicy,
          }
          if (session.model && session.model !== 'default') turnStartParams.model = session.model
          if (session.effort) turnStartParams.effort = session.effort

          session.client
            .request('turn/start', turnStartParams, waits.reply)
            .then((reply) => {
              if (reply.error) {
                finishReject(new Error(explainRpc(reply.error)))
                return
              }
              const turnRec = asRecord(asRecord(reply.result)?.turn)
              if (typeof turnRec?.id === 'string' && turnRec.id && session.activeTurn) {
                session.activeTurn.turnId = turnRec.id
                if (aborted) sendInterrupt()
              }
            })
            .catch((error: unknown) => {
              finishReject(error instanceof Error ? error : new Error(String(error)))
            })
        })
      } catch (error) {
        if (session.client.isClosed()) {
          sessions.delete(session.bridgeSessionId)
        }
        throw error
      } finally {
        if (turnTimer) clearTimeout(turnTimer)
        if (maxTimer) clearTimeout(maxTimer)
        request.signal?.removeEventListener('abort', onAbort)
        session.activeTurn = undefined
        if (session.pendingClose) {
          void closeSession(session.bridgeSessionId)
        } else if (sessions.has(session.bridgeSessionId)) {
          touchIdleTimer(session.bridgeSessionId)
        }
      }
    },

    listSessions(): SessionSummary[] {
      const list: SessionSummary[] = []
      for (const [id, session] of sessions) {
        if (session.client.isClosed()) {
          sessions.delete(id)
          clearIdleTimer(id)
          continue
        }
        list.push({
          sessionId: session.bridgeSessionId,
          provider: 'codex',
          cwd: session.cwd,
          ...(session.model ? { model: session.model } : {}),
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
