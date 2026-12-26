import { lstatSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { normalizeAcpPath } from './tool-normalize.ts'
import type {
  PermissionDecision,
  PermissionMode,
  PermissionOption,
  PermissionPrompt,
  ProviderId,
} from './types.ts'

export type PermissionDisposition = 'allow' | 'ask' | 'deny'

export interface RawPermissionRequest {
  sessionId?: string
  toolCall?: {
    toolCallId?: string
    title?: string | null
    kind?: string | null
    locations?: unknown
    content?: unknown
    rawInput?: unknown
  }
  subject?: {
    type?: string
    command?: string
  }
  options?: readonly {
    optionId?: string
    name?: string
    kind?: string
    _meta?: unknown
  }[]
  _meta?: unknown
}

const RAW_INPUT_PATH_KEYS = ['path', 'filePath', 'file_path', 'targetFile', 'TargetFile'] as const
const MAX_CHANGED_PATHS = 256
const READ_KINDS = new Set(['read', 'search', 'list', 'fetch', 'think'])
const MUTATION_KINDS = new Set(['edit', 'delete', 'move', 'write'])
const SECURITY_WARNING_META_KEY = 'agy.security.warning'

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function checkablePath(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.trim().length === 0 || value.includes('\0')) return undefined
  const trimmed = normalizeAcpPath(value)
  if (isAbsolute(trimmed)) return trimmed
  if (trimmed.startsWith('~') || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(trimmed)) return undefined
  if (sep === '/' && trimmed.includes('\\')) return undefined
  return trimmed
}

function resolveAgainstCwd(target: string, cwd: string): string | undefined {
  if (isAbsolute(target)) return target
  if (!cwd.trim()) return undefined
  return resolve(cwd, target)
}

/**
 * Resolves symlinks along existing ancestor components so a symlinked directory inside the
 * workspace cannot be used to escape containment checks. Fails closed on unexpected FS errors.
 */
export function canonicalPathForContainment(target: string): string | undefined {
  let candidate = target
  const missing: string[] = []

  while (true) {
    try {
      return resolve(realpathSync.native(candidate), ...missing)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return undefined
    }
    try {
      lstatSync(candidate)
      return undefined
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return undefined
    }
    const parent = dirname(candidate)
    if (parent === candidate) return undefined
    missing.unshift(basename(candidate))
    candidate = parent
  }
}

export function isPathWithinWorkspace(target: string, cwd: string): boolean {
  const canonicalRoot = canonicalPathForContainment(cwd)
  const resolved = resolveAgainstCwd(target, cwd)
  const canonicalTarget = resolved ? canonicalPathForContainment(resolved) : undefined
  if (!canonicalRoot || !canonicalTarget) return false
  const rel = relative(canonicalRoot, canonicalTarget)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

/**
 * Extracts every file path a tool call references. Returns `'unknown'` if a path cannot
 * be safely inspected, so folder containment fails closed.
 */
export function extractToolPaths(toolCall: RawPermissionRequest['toolCall']): readonly string[] | 'unknown' {
  if (!toolCall) return []
  const paths = new Set<string>()
  let sawUncheckable = false

  if (Array.isArray(toolCall.locations)) {
    for (const entry of toolCall.locations) {
      const record = asRecord(entry)
      const path = checkablePath(record?.path ?? record?.uri)
      if (path) paths.add(path)
      else sawUncheckable = true
    }
  }

  if (Array.isArray(toolCall.content)) {
    for (const entry of toolCall.content) {
      const record = asRecord(entry)
      if (record?.type === 'diff') {
        if (Array.isArray(record.changes)) {
          if (record.path !== undefined && record.path !== null) {
            const path = checkablePath(record.path)
            if (path) paths.add(path)
            else sawUncheckable = true
          }
          for (const rawChange of record.changes) {
            const change = asRecord(rawChange)
            const op = change?.operation
            if (op === 'move') {
              const oldP = checkablePath(change?.oldPath)
              const newP = checkablePath(change?.path)
              if (oldP) paths.add(oldP)
              else sawUncheckable = true
              if (newP) paths.add(newP)
              else sawUncheckable = true
            } else if (op === 'add' || op === 'delete' || op === 'modify' || op === 'copy') {
              const p = checkablePath(change?.path)
              if (p) paths.add(p)
              else sawUncheckable = true
            } else {
              sawUncheckable = true
            }
          }
        } else {
          const path = checkablePath(record.path)
          if (path) paths.add(path)
          else sawUncheckable = true
        }
      }
    }
  }

  const rawInput = asRecord(toolCall.rawInput)
  if (rawInput) {
    for (const key of RAW_INPUT_PATH_KEYS) {
      if (key in rawInput) {
        const path = checkablePath(rawInput[key])
        if (path) paths.add(path)
        else sawUncheckable = true
      }
    }
  }

  if (sawUncheckable || paths.size > MAX_CHANGED_PATHS) return 'unknown'
  return [...paths]
}

function extractCommand(request: RawPermissionRequest): string | undefined {
  if (request.subject?.type === 'command' && typeof request.subject.command === 'string') {
    const trimmed = request.subject.command.trim()
    if (trimmed) return trimmed
  }
  const rawInput = asRecord(request.toolCall?.rawInput)
  if (!rawInput) return undefined
  for (const key of ['command', 'CommandLine', 'command_line', 'commandLine']) {
    const value = rawInput[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return undefined
}

function extractSecurityWarning(meta: unknown): string | undefined {
  const warning = asRecord(asRecord(meta)?.[SECURITY_WARNING_META_KEY])
  if (!warning) return undefined
  const text =
    (typeof warning.message === 'string' && warning.message.trim()) ||
    (typeof warning.title === 'string' && warning.title.trim()) ||
    ''
  return text || undefined
}

/** Parses an ACP `session/request_permission` payload into a normalized prompt for policy & host UI. */
export function parsePermissionPrompt(
  provider: ProviderId,
  sessionId: string,
  raw: RawPermissionRequest,
): PermissionPrompt {
  const toolCall = raw.toolCall
  const toolCallId = typeof toolCall?.toolCallId === 'string' ? toolCall.toolCallId : ''
  const isUserQuestion = provider === 'antigravity' && toolCallId.startsWith('interaction_')

  const kiroMeta = asRecord(asRecord(raw._meta)?.kiro)
  const isTurnReview = provider === 'kiro' && kiroMeta?.type === 'turn_approval'

  const command = extractCommand(raw)
  const consent = asRecord(kiroMeta?.consent)
  const consentResource = typeof consent?.resource === 'string' ? consent.resource.trim() : undefined

  let kind = command ? 'execute' : (typeof toolCall?.kind === 'string' && toolCall.kind.trim()) || 'other'
  if (isTurnReview) {
    kind = 'edit'
  } else if (kind === 'other') {
    const capability = typeof consent?.capability === 'string' ? consent.capability : undefined
    if (capability === 'fs_write') kind = 'edit'
    else if (capability === 'fs_read') kind = 'read'
  }

  const files: string[] = []
  if (isTurnReview && Array.isArray(kiroMeta?.files)) {
    const seen = new Set<string>()
    for (const entry of kiroMeta.files) {
      const path = typeof entry === 'string' ? entry : asRecord(entry)?.path
      if (typeof path !== 'string' || !path.trim()) continue
      const normalized = normalizeAcpPath(path)
      if (seen.has(normalized)) continue
      seen.add(normalized)
      files.push(normalized)
    }
  } else {
    const extracted = extractToolPaths(toolCall)
    if (extracted !== 'unknown') files.push(...extracted)
    else if (consentResource) files.push(consentResource)
  }

  const rawTitle = typeof toolCall?.title === 'string' ? toolCall.title.trim() : ''
  const title = isTurnReview
    ? 'Review file changes'
    : rawTitle || (command ? `Run command: ${command}` : consentResource ? `${kind}: ${consentResource}` : `Allow ${kind}`)

  const detail = isTurnReview && files.length > 0
    ? files.join('\n')
    : command ?? (files.length > 0 ? files.join(', ') : consentResource)

  const options: PermissionOption[] = []
  for (const option of raw.options ?? []) {
    if (typeof option.optionId !== 'string' || !option.optionId.trim()) continue
    const warning = extractSecurityWarning(option._meta)
    options.push({
      optionId: option.optionId,
      name: typeof option.name === 'string' && option.name.trim() ? option.name.trim() : option.optionId,
      kind: typeof option.kind === 'string' ? option.kind : 'other',
      ...(warning ? { warning } : {}),
    })
  }

  return {
    provider,
    sessionId,
    kind,
    title,
    ...(detail ? { detail } : {}),
    ...(files.length > 0 ? { files } : {}),
    ...(command ? { command } : {}),
    isUserQuestion,
    isTurnReview,
    options,
  }
}

export interface PolicyEvaluationInput {
  mode: PermissionMode
  cwd: string
  prompt: PermissionPrompt
  raw: RawPermissionRequest
  sessionApproved: boolean
  /** When true in `host` mode, delegates non-read checks to the host's native permission handler. */
  delegateHostPermissions?: boolean
}

/**
 * Decides whether a permission request should be auto-allowed, denied, or shown to the user.
 * Follows T3 Code's safeguards (`packages/provider-acp/src/server/clientPolicy.ts`):
 * - Antigravity `interaction_` / Codex user-input questions always prompt the user.
 * - Workspace reads stay inside `cwd`; unknown/escaping paths are never auto-approved in restricted modes.
 * - `host` mode follows the calling coding agent's own permissions (delegating to `onPermission`
 *   when `delegateHostPermissions` is true, or auto-approving one-time grants otherwise).
 * - Kiro auto-approvals never pick `allow_always` because it persists outside the session.
 */
export function evaluatePermissionPolicy(input: PolicyEvaluationInput): PermissionDisposition {
  const { mode, cwd, prompt, raw, sessionApproved, delegateHostPermissions } = input

  if (prompt.isUserQuestion) return 'ask'

  const ensureKiroOnce = (disposition: PermissionDisposition): PermissionDisposition => {
    if (disposition === 'allow' && prompt.provider === 'kiro') {
      const hasOnce = prompt.options.some((option) => option.kind === 'allow_once')
      if (!hasOnce) return 'ask'
    }
    return disposition
  }

  if (prompt.isTurnReview) {
    if (mode === 'read-only') return 'deny'
    if (mode === 'full-access') return ensureKiroOnce('allow')
    if (mode === 'host') return ensureKiroOnce(delegateHostPermissions ? 'ask' : 'allow')
    if (mode === 'auto-edits') {
      const files = prompt.files ?? []
      const inWorkspace = files.length > 0 && files.every((target) => isPathWithinWorkspace(target, cwd))
      return ensureKiroOnce(inWorkspace ? 'allow' : 'ask')
    }
    return 'ask'
  }

  const paths = extractToolPaths(raw.toolCall)
  const pathsStayInsideWorkspace =
    paths !== 'unknown' && (paths.length === 0 || paths.every((target) => isPathWithinWorkspace(target, cwd)))

  if (READ_KINDS.has(prompt.kind)) {
    if (pathsStayInsideWorkspace) return ensureKiroOnce('allow')
    if (mode === 'read-only') return 'deny'
    if (mode === 'full-access' || (mode === 'host' && !delegateHostPermissions)) {
      return ensureKiroOnce('allow')
    }
    return 'ask'
  }

  let disposition: PermissionDisposition
  switch (mode) {
    case 'read-only':
      disposition = 'deny'
      break
    case 'full-access':
      disposition = 'allow'
      break
    case 'host':
      disposition = delegateHostPermissions ? 'ask' : 'allow'
      break
    case 'auto-edits':
      disposition = MUTATION_KINDS.has(prompt.kind) && paths !== 'unknown' && paths.length > 0 && pathsStayInsideWorkspace
        ? 'allow'
        : sessionApproved
          ? 'allow'
          : 'ask'
      break
    case 'supervised':
      disposition = sessionApproved ? 'allow' : 'ask'
      break
  }

  // Kiro's `allow_always` saves a consent rule outside this session; downgrade to ask if no one-time option exists.
  return ensureKiroOnce(disposition)
}

export function pickPermissionDecision(
  disposition: 'allow' | 'deny',
  prompt: PermissionPrompt,
): PermissionDecision {
  if (disposition === 'allow') {
    const allowOnce = prompt.options.find((option) => option.kind === 'allow_once')
    if (allowOnce) return { outcome: 'selected', optionId: allowOnce.optionId }
    if (prompt.provider !== 'kiro') {
      const allowAlways = prompt.options.find((option) => option.kind === 'allow_always')
      if (allowAlways) return { outcome: 'selected', optionId: allowAlways.optionId }
    }
    return { outcome: 'cancelled' }
  }
  const rejectOnce = prompt.options.find((option) => option.kind === 'reject_once')
  if (rejectOnce) return { outcome: 'selected', optionId: rejectOnce.optionId }
  const rejectAlways = prompt.options.find((option) => option.kind === 'reject_always')
  if (rejectAlways) return { outcome: 'selected', optionId: rejectAlways.optionId }
  return { outcome: 'cancelled' }
}

/** Converts our internal decision into the ACP `session/request_permission` response payload. */
export function toAcpPermissionResult(decision: PermissionDecision): {
  outcome: { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' }
} {
  return decision.outcome === 'selected'
    ? { outcome: { outcome: 'selected', optionId: decision.optionId } }
    : { outcome: { outcome: 'cancelled' } }
}
