import { relative, resolve } from 'node:path'
import type { PlanEntry, ToolCallDiff } from './types.ts'

export type NativeToolKind =
  | 'shell'
  | 'read'
  | 'glob'
  | 'grep'
  | 'webfetch'
  | 'websearch'
  | 'write'
  | 'edit'
  | 'subagent'
  | 'todowrite'
  | 'generic'

export interface AcpToolSnapshot {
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

export interface NormalizedToolCall {
  /** Native OpenCode/Pi tool name (`shell`, `read`, `glob`, `grep`, `webfetch`, `websearch`, `write`, `edit`, `subagent`, or clean generic name). */
  toolName: string
  kind: NativeToolKind
  /** Normalized input object matching OpenCode & Pi native tool schemas (no `null` values or noisy internal keys). */
  input: Record<string, unknown>
  /** Compact primary display target (command, path, pattern, url, query, or title). */
  label: string
}

export type NormalizedTodoStatus = 'pending' | 'in_progress' | 'completed' | 'cancelled'

export interface NormalizedTodo {
  content: string
  status: NormalizedTodoStatus
}

/** OpenCode native tool names with specialized TUI schemas — only emit these when inputs match their schema. */
const SPECIALIZED_OPENCODE_TOOLS = new Set([
  'shell',
  'bash',
  'glob',
  'read',
  'grep',
  'webfetch',
  'websearch',
  'write',
  'edit',
  'subagent',
  'task',
  'execute',
  'patch',
  'apply_patch',
  'todowrite',
  'question',
  'skill',
])

/** Noisy transport/runtime parameters stripped from generic tool summaries. */
const NOISY_INPUT_KEYS = new Set([
  'WaitMsBeforeAsync',
  'NotificationTimeoutSeconds',
  'IsDaemon',
  'toolSummary',
  'run_in_background',
  'YieldMs',
  'Blocking',
])

/** Fixes Windows paths emitted with a leading slash by Antigravity ACP (e.g. `/C:/Users/...` -> `C:/Users/...`). */
export function normalizeAcpPath(raw: string): string {
  let trimmed = raw.trim()
  if (trimmed.startsWith('file://')) {
    if (trimmed.startsWith('file:///')) {
      try {
        trimmed = decodeURIComponent(new URL(trimmed).pathname)
      } catch {
        trimmed = trimmed.slice('file://'.length)
      }
    } else {
      const rest = trimmed.slice('file://'.length)
      try {
        trimmed = decodeURIComponent(rest)
      } catch {
        trimmed = rest
      }
    }
  }
  if (/^\/[A-Za-z]:[\\/]/.test(trimmed)) {
    return trimmed.slice(1)
  }
  return trimmed
}

/** Formats a path relative to `cwd` when inside the workspace, matching OpenCode/Pi displays. */
export function formatDisplayPath(raw: string, cwd?: string): string {
  const normalized = normalizeAcpPath(raw)
  if (!cwd) return normalized
  try {
    const absTarget = resolve(cwd, normalized)
    const absCwd = resolve(cwd)
    const rel = relative(absCwd, absTarget)
    if (rel && !rel.startsWith('..') && !/^[A-Za-z]:/.test(rel)) {
      return rel
    }
  } catch {
    // Fall back to normalized path.
  }
  return normalized
}

function sameDirectory(a: string, b: string): boolean {
  const norm = (value: string) =>
    normalizeAcpPath(resolve(value)).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  try {
    return norm(a) === norm(b)
  } catch {
    return false
  }
}

function pickString(record: Record<string, unknown> | undefined, keys: readonly string[]): string | undefined {
  if (!record) return undefined
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return undefined
}

function pickRawString(record: Record<string, unknown> | undefined, keys: readonly string[]): string | undefined {
  if (!record) return undefined
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.length > 0) return value
  }
  return undefined
}

function pickPositiveInt(record: Record<string, unknown> | undefined, keys: readonly string[]): number | undefined {
  if (!record) return undefined
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'number' && Number.isFinite(value) && value >= 1) {
      return Math.floor(value)
    }
  }
  return undefined
}

function cleanInputRecord(input: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!input) return {}
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(input)) {
    if (value === null || value === undefined || NOISY_INPUT_KEYS.has(key)) continue
    if (typeof value === 'string' && !value.trim()) continue
    out[key] = value
  }
  return out
}

function matchesAny(value: string, patterns: readonly RegExp[]): boolean {
  return patterns.some((pattern) => pattern.test(value))
}

const SHELL_NAMES = [
  /^(run_command|execute_bash|execute_pwsh|execute_shell|execute_command|shell|bash|terminal|powershell|cmd|run_shell)$/i,
]
const READ_NAMES = [
  /^(read_file|view_file|fs_read|read|cat|view_file_outline|view_code_item|read_resource)$/i,
]
const GLOB_NAMES = [
  /^(glob|find_by_name|find_files|list_files|list_dir|list_directory|ls)$/i,
]
const GREP_NAMES = [
  /^(grep|grep_search|ripgrep|rg|search_files|search_content|code_search|find_in_files)$/i,
]
const WEBFETCH_NAMES = [/^(webfetch|web_fetch|read_url_content|fetch_url|http_get|fetch)$/i]
const WEBSEARCH_NAMES = [/^(websearch|web_search|search_web|google_search|internet_search)$/i]
const WRITE_NAMES = [/^(write_to_file|write_file|create_file|fs_write|write)$/i]
const EDIT_NAMES = [
  /^(edit|edit_file|multi_edit|multiedit|replace_file_content|multi_replace_file_content|patch|apply_patch|str_replace|modify_file)$/i,
]
const SUBAGENT_NAMES = [/^(subagent|task|invoke_subagent|use_subagent|delegate|agent)$/i]

function stripTitlePrefix(title: string, prefixes: readonly RegExp[]): string {
  let result = title.trim()
  for (const prefix of prefixes) {
    result = result.replace(prefix, '').trim()
  }
  return result
}

/**
 * Returns true when an ACP `tool_call` already carries meaningful arguments or target info
 * (or has already finished) so hosts can emit a complete native tool card immediately without
 * freezing an empty `{}` stub while streaming.
 */
export function hasReadyToolInput(tool: AcpToolSnapshot): boolean {
  if (tool.status === 'completed' || tool.status === 'failed') return true
  if (tool.input && Object.keys(cleanInputRecord(tool.input)).length > 0) return true
  if (tool.locations && tool.locations.length > 0) return true
  if (tool.diffs && tool.diffs.length > 0) return true
  const title = tool.title.trim()
  if (title && !/^(tool call|running|pending|run command|read file|edit file|search|execute|terminal)$/i.test(title)) {
    return true
  }
  return false
}

/**
 * Maps an ACP tool call from `agy acp` or `kiro-cli acp` into OpenCode & Pi's canonical native
 * tool representation (`shell`, `read`, `glob`, `grep`, `webfetch`, `websearch`, `write`, `edit`,
 * `subagent`, or clean `generic`), matching OpenCode's TUI component schemas and activity counters.
 */
export function normalizeAcpToolCall(tool: AcpToolSnapshot, cwd?: string): NormalizedToolCall {
  const rawName = (tool.name ?? '').trim()
  const lowerKind = (tool.kind ?? '').trim().toLowerCase()
  const title = tool.title.trim()
  const input = tool.input
  const firstLocation = tool.locations?.[0] ? normalizeAcpPath(tool.locations[0]) : undefined
  const firstDiffPath = tool.diffs?.[0]?.path ? normalizeAcpPath(tool.diffs[0].path) : undefined

  // 1. Shell / Command execution -> OpenCode native `shell` ($ <command>\n<output>, counts as `N commands`)
  const command = pickString(input, ['command', 'CommandLine', 'cmd', 'commandLine', 'script'])
  const isShell =
    lowerKind === 'execute' ||
    matchesAny(rawName, SHELL_NAMES) ||
    (Boolean(command) && lowerKind !== 'search' && lowerKind !== 'fetch')
  if (isShell) {
    const resolvedCommand =
      command ??
      (title && !/^(run command|execute|terminal|shell|bash)$/i.test(title) ? title : undefined)
    if (resolvedCommand) {
      const rawWorkdir = pickString(input, ['workdir', 'cwd', 'Cwd', 'workingDirectory', 'working_directory'])
      const workdir =
        rawWorkdir && (!cwd || !sameDirectory(rawWorkdir, cwd)) ? normalizeAcpPath(rawWorkdir) : undefined
      return {
        toolName: 'shell',
        kind: 'shell',
        input: {
          command: resolvedCommand,
          ...(workdir ? { workdir } : {}),
        },
        label: resolvedCommand,
      }
    }
  }

  // 2. Web search -> OpenCode native `websearch` (`◈ Web Search "<query>"`, groups in `→ Explored`)
  const isWebSearch = matchesAny(rawName, WEBSEARCH_NAMES)
  if (isWebSearch) {
    const query =
      pickString(input, ['query', 'Query', 'q', 'search', 'term']) ??
      stripTitlePrefix(title, [/^web\s*search:?\s*/i, /^search\s+web:?\s*/i])
    if (query) {
      return {
        toolName: 'websearch',
        kind: 'websearch',
        input: { query },
        label: query,
      }
    }
  }

  // 3. Web fetch -> OpenCode native `webfetch` (`% WebFetch <url>`, groups in `→ Explored`)
  const url = pickString(input, ['url', 'Url', 'URL', 'uri', 'href'])
  const isWebFetch = lowerKind === 'fetch' || matchesAny(rawName, WEBFETCH_NAMES)
  if (isWebFetch && url) {
    return {
      toolName: 'webfetch',
      kind: 'webfetch',
      input: { url },
      label: url,
    }
  }

  // 4. Glob / File finder -> OpenCode native `glob` (`✱ Glob "<pattern>" in <path>`, groups in `→ Explored`)
  const isGlob = matchesAny(rawName, GLOB_NAMES)
  if (isGlob) {
    const rawPath =
      pickString(input, ['path', 'Path', 'SearchDirectory', 'DirectoryPath', 'directory', 'dir']) ?? firstLocation
    const pattern =
      pickString(input, ['pattern', 'Pattern', 'glob', 'Glob', 'query', 'Query', 'filter']) ??
      (rawPath ? '*' : undefined)
    if (pattern) {
      const path = rawPath ? normalizeAcpPath(rawPath) : undefined
      return {
        toolName: 'glob',
        kind: 'glob',
        input: {
          pattern,
          ...(path ? { path } : {}),
        },
        label: path ? `${pattern} in ${formatDisplayPath(path, cwd)}` : pattern,
      }
    }
  }

  // 5. Grep / Content search -> OpenCode native `grep` (`✱ Grep "<pattern>" in <path>`, groups in `→ Explored`)
  const isGrep = matchesAny(rawName, GREP_NAMES) || (lowerKind === 'search' && !isWebSearch)
  if (isGrep) {
    const pattern =
      pickString(input, ['pattern', 'Pattern', 'query', 'Query', 'regex', 'Regex', 'search', 'text']) ??
      stripTitlePrefix(title, [/^(grep|search):?\s*/i])
    const rawPath =
      pickString(input, ['path', 'Path', 'SearchPath', 'SearchDirectory', 'directory', 'dir']) ?? firstLocation
    if (pattern) {
      const path = rawPath ? normalizeAcpPath(rawPath) : undefined
      return {
        toolName: 'grep',
        kind: 'grep',
        input: {
          pattern,
          ...(path ? { path } : {}),
        },
        label: path ? `${pattern} in ${formatDisplayPath(path, cwd)}` : pattern,
      }
    }
  }

  // 6. Read file -> OpenCode native `read` (`→ Explored: N reads` / `→ Read <path>`)
  const isRead = lowerKind === 'read' || matchesAny(rawName, READ_NAMES)
  if (isRead) {
    const rawPath =
      pickString(input, [
        'path',
        'Path',
        'filePath',
        'file_path',
        'AbsolutePath',
        'TargetFile',
        'DirectoryPath',
        'file',
      ]) ??
      firstLocation ??
      stripTitlePrefix(title, [/^(read\s+file|read|view\s+file|view|file):?\s*/i])
    if (rawPath) {
      const path = normalizeAcpPath(rawPath)
      const offset = pickPositiveInt(input, ['offset', 'StartLine', 'startLine', 'start_line'])
      let limit = pickPositiveInt(input, ['limit', 'Limit', 'maxLines', 'max_lines'])
      const endLine = pickPositiveInt(input, ['EndLine', 'endLine', 'end_line'])
      if (limit === undefined && endLine !== undefined) {
        const start = offset ?? 1
        if (endLine >= start) limit = endLine - start + 1
      }
      return {
        toolName: 'read',
        kind: 'read',
        input: {
          path,
          ...(offset !== undefined ? { offset } : {}),
          ...(limit !== undefined ? { limit } : {}),
        },
        label: formatDisplayPath(path, cwd),
      }
    }
  }

  // 7. Write file -> OpenCode native `write` (`# Wrote <path>` with syntax-highlighted code, counts as `1 edit`)
  const writeContent = pickRawString(input, ['content', 'Content', 'CodeContent', 'file_text', 'text'])
  const isWrite = matchesAny(rawName, WRITE_NAMES)
  if (isWrite && writeContent !== undefined) {
    const rawPath =
      pickString(input, ['path', 'Path', 'TargetFile', 'filePath', 'file_path', 'file']) ??
      firstDiffPath ??
      firstLocation
    if (rawPath) {
      const path = normalizeAcpPath(rawPath)
      return {
        toolName: 'write',
        kind: 'write',
        input: { path, content: writeContent },
        label: formatDisplayPath(path, cwd),
      }
    }
  }

  // 8. Edit / Patch / Delete file -> OpenCode native `edit` (`← Edit <path>`, counts as `1 edit`)
  const isEdit =
    lowerKind === 'edit' || lowerKind === 'delete' || lowerKind === 'move' || matchesAny(rawName, EDIT_NAMES) || isWrite
  if (isEdit) {
    const rawPath =
      pickString(input, ['path', 'Path', 'TargetFile', 'filePath', 'file_path', 'file']) ??
      firstDiffPath ??
      firstLocation ??
      stripTitlePrefix(title, [/^(edit|write|patch|modify|delete|update)\s*(file)?:?\s*/i])
    if (rawPath) {
      const path = normalizeAcpPath(rawPath)
      return {
        toolName: 'edit',
        kind: 'edit',
        input: { path },
        label: formatDisplayPath(path, cwd),
      }
    }
  }

  // 9. Subagent delegation -> OpenCode native `subagent`
  if (matchesAny(rawName, SUBAGENT_NAMES)) {
    const description =
      pickString(input, ['description', 'Role', 'role', 'task', 'Prompt', 'prompt']) ?? (title || 'Subagent task')
    const agent = pickString(input, ['agent', 'TypeName', 'subagent_type', 'name'])
    return {
      toolName: 'subagent',
      kind: 'subagent',
      input: {
        description: description.slice(0, 140),
        ...(agent ? { agent } : {}),
      },
      label: description.slice(0, 140),
    }
  }

  // 10. Generic / MCP / custom tool -> OpenCode `GenericTool` (`✓ <name> [key=val, ...]`)
  const cleaned = cleanInputRecord(input)
  if (Object.keys(cleaned).length === 0 && firstLocation) {
    cleaned.path = firstLocation
  }
  const preferredName = (rawName || title || (lowerKind ? `acp:${lowerKind}` : 'tool'))
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 64)
  const toolName = SPECIALIZED_OPENCODE_TOOLS.has(preferredName.toLowerCase())
    ? `acp:${preferredName}`
    : preferredName
  return {
    toolName,
    kind: 'generic',
    input: cleaned,
    label: title || toolName,
  }
}

/** Converts ACP `plan` entries into OpenCode's native `todowrite` todo schema. */
export function normalizePlanTodos(entries: readonly PlanEntry[]): NormalizedTodo[] {
  const result: NormalizedTodo[] = []
  for (const entry of entries) {
    const content = entry.content.trim()
    if (!content) continue
    const raw = entry.status.trim().toLowerCase()
    const status: NormalizedTodoStatus =
      raw === 'completed' || raw === 'done'
        ? 'completed'
        : raw === 'in_progress' || raw === 'in-progress' || raw === 'running' || raw === 'active'
          ? 'in_progress'
          : raw === 'cancelled' || raw === 'canceled' || raw === 'skipped'
            ? 'cancelled'
            : 'pending'
    result.push({ content, status })
  }
  return result
}
