export type ProviderId = 'antigravity' | 'kiro' | 'claude' | 'codex'

export type PermissionMode = 'host' | 'read-only' | 'supervised' | 'auto-edits' | 'full-access'

export const PERMISSION_MODES: readonly PermissionMode[] = [
  'host',
  'read-only',
  'supervised',
  'auto-edits',
  'full-access',
] as const

export interface ModelOption {
  id: string
  name: string
  description?: string
  isDefault?: boolean
  effortLevels?: readonly string[]
  defaultEffort?: string
  contextWindow?: number
  maxOutputTokens?: number
  input?: readonly ('text' | 'image')[]
}

export interface TurnUsage {
  inputTokens?: number
  outputTokens?: number
  cachedReadTokens?: number
  cachedWriteTokens?: number
  thoughtTokens?: number
  totalTokens?: number
}

export interface PlanEntry {
  content: string
  status: string
}

export interface AgentOption {
  id: string
  name: string
  description?: string
  isDefault?: boolean
}

export interface ProviderStatus {
  provider: ProviderId
  installed: boolean
  version?: string
  signedIn: boolean
  account?: string
  issue?: string
  profileDir?: string
  models?: readonly ModelOption[]
  agents?: readonly AgentOption[]
  defaultModel?: string
  defaultAgent?: string
}

export interface PermissionOption {
  optionId: string
  name: string
  kind: string
  warning?: string
}

export interface PermissionPrompt {
  provider: ProviderId
  sessionId: string
  kind: string
  title: string
  detail?: string
  files?: readonly string[]
  command?: string
  /** True when the agent uses request_permission to ask the user a question rather than approve a tool. */
  isUserQuestion: boolean
  /** True when Kiro asks the user to review end-of-turn file changes. */
  isTurnReview: boolean
  options: readonly PermissionOption[]
}

export type PermissionDecision =
  | { outcome: 'selected'; optionId: string; rememberForSession?: boolean }
  | { outcome: 'cancelled' }

export interface ToolCallDiff {
  path: string
  oldText?: string
  newText?: string
}

export type TurnEvent =
  | { type: 'text'; text: string }
  | { type: 'thought'; text: string }
  | {
      type: 'tool_call'
      toolCallId: string
      name?: string
      title: string
      kind?: string
      status?: string
      input?: Record<string, unknown>
      output?: string
      locations?: readonly string[]
      diffs?: readonly ToolCallDiff[]
      isError?: boolean
    }
  | { type: 'plan'; entries: readonly PlanEntry[] }
  | { type: 'usage'; usage: TurnUsage }
  | { type: 'status'; message: string }

export interface PromptImage {
  data: string
  mimeType: string
  filename?: string
}

export interface TurnRequest {
  prompt: string
  images?: readonly PromptImage[]
  cwd: string
  sessionId?: string
  model?: string
  effort?: string
  agent?: string
  permissionMode?: PermissionMode
  /**
   * When true in `host` mode, forwards non-read permission requests to `onPermission` so hosts
   * with a native permission engine (like OpenCode's `ctx.permission.assert`) enforce their own rules.
   * When false/omitted in `host` mode, auto-approves one-time grants (for hosts that gate the tool/turn externally).
   */
  delegateHostPermissions?: boolean
  signal?: AbortSignal
  onEvent?: (event: TurnEvent) => void
  onPermission?: (prompt: PermissionPrompt) => Promise<PermissionDecision>
}

export interface RecordedToolCall {
  id: string
  name?: string
  title: string
  kind?: string
  status?: string
  input?: Record<string, unknown>
  output?: string
  locations?: readonly string[]
  diffs?: readonly ToolCallDiff[]
  isError?: boolean
}

export interface TurnResult {
  provider: ProviderId
  sessionId: string
  text: string
  thoughts: string
  stopReason: string
  model?: string
  agent?: string
  effort?: string
  permissionMode: PermissionMode
  toolCalls: readonly RecordedToolCall[]
  usage?: TurnUsage
}

export interface SessionSummary {
  sessionId: string
  provider: ProviderId
  cwd: string
  model?: string
  agent?: string
  effort?: string
  permissionMode: PermissionMode
  createdAt: number
  lastUsedAt: number
  turns: number
}

export interface AcpSelectValue {
  value: string
  name: string
  description?: string | null
}

export interface AcpSelectGroup {
  group: string
  name: string
  options: readonly AcpSelectValue[]
}

export interface AcpConfigOption {
  id: string
  name?: string
  description?: string | null
  category?: string | null
  type: string
  currentValue?: unknown
  options?: readonly (AcpSelectValue | AcpSelectGroup)[]
}

export function flattenSelectOptions(option: AcpConfigOption | undefined): AcpSelectValue[] {
  if (!option || option.type !== 'select' || !Array.isArray(option.options)) return []
  const values: AcpSelectValue[] = []
  for (const entry of option.options) {
    if ('value' in entry && typeof entry.value === 'string') {
      values.push(entry)
    } else if ('options' in entry && Array.isArray(entry.options)) {
      for (const nested of entry.options) {
        if (typeof nested.value === 'string') values.push(nested)
      }
    }
  }
  return values
}

export function isPermissionMode(value: unknown): value is PermissionMode {
  return typeof value === 'string' && (PERMISSION_MODES as readonly string[]).includes(value)
}
