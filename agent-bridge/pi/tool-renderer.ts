import {
  formatDisplayPath,
  normalizeAcpToolCall,
  normalizePlanTodos,
  type NativeToolKind,
  type NormalizedTodo,
  type NormalizedToolCall,
} from '../core/tool-normalize.ts'
import type { PlanEntry, ProviderId, RecordedToolCall } from '../core/types.ts'
import type { PiComponent, PiCustomMessage, PiMessageRenderOptions, PiTheme } from './types.ts'

export const PI_TOOL_BLOCK_CUSTOM_TYPE = 'agent-bridge-tools'

export interface PiToolBlockEntry {
  id: string
  normalized: NormalizedToolCall
  status?: string
  output?: string
  isError?: boolean
  diffs?: readonly { path: string; oldText?: string; newText?: string }[]
}

export interface PiToolBlockDetails {
  provider: ProviderId
  cwd?: string
  tools: readonly PiToolBlockEntry[]
  todos?: readonly NormalizedTodo[]
}

const EXPLORATION_KINDS = new Set<NativeToolKind>(['read', 'glob', 'grep', 'webfetch', 'websearch'])
const SHELL_PREVIEW_LINES = 6
const GENERIC_PREVIEW_LINES = 8
const ANSI_PATTERN = /\x1b\[[0-9;]*m/g

function visibleLength(text: string): number {
  return text.replace(ANSI_PATTERN, '').length
}

function truncateLine(text: string, maxCols: number): string {
  if (maxCols <= 1) return text.slice(0, Math.max(0, maxCols))
  const clean = text.replace(/\t/g, '  ').replace(/\r/g, '')
  if (clean.length <= maxCols) return clean
  return `${clean.slice(0, maxCols - 1)}…`
}

function wrapPlainText(text: string, maxCols: number): string[] {
  const limit = Math.max(12, maxCols)
  const out: string[] = []
  for (const rawLine of text.replace(/\r\n/g, '\n').replace(/\t/g, '  ').split('\n')) {
    if (rawLine.length <= limit) {
      out.push(rawLine)
      continue
    }
    let rest = rawLine
    while (rest.length > limit) {
      out.push(rest.slice(0, limit))
      rest = rest.slice(limit)
    }
    if (rest.length > 0) out.push(rest)
  }
  return out
}

function padBackgroundLine(content: string, width: number, padX: number, bgFn: (s: string) => string): string {
  const left = ' '.repeat(padX)
  const used = padX + visibleLength(content)
  const rightPad = Math.max(0, width - used)
  return bgFn(`${left}${content}${' '.repeat(rightPad)}`)
}

function formatPrimitiveArgs(input: Record<string, unknown>): string {
  const pairs: string[] = []
  for (const [key, value] of Object.entries(input)) {
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      const compact = String(value).replace(/\s+/g, ' ').trim()
      pairs.push(`${key}=${compact.length > 60 ? `${compact.slice(0, 59)}…` : compact}`)
    }
  }
  return pairs.length > 0 ? `[${pairs.join(', ')}]` : ''
}

function summarizeToolsLine(tools: readonly PiToolBlockEntry[]): string {
  const counts = { command: 0, edit: 0, read: 0, tool: 0 }
  for (const entry of tools) {
    if (entry.normalized.kind === 'shell') counts.command += 1
    else if (entry.normalized.kind === 'read') counts.read += 1
    else if (entry.normalized.kind === 'edit' || entry.normalized.kind === 'write') counts.edit += 1
    else counts.tool += 1
  }
  return Object.entries(counts)
    .filter(([, count]) => count > 0)
    .map(([label, count]) => `${count} ${label}${count === 1 ? '' : 's'}`)
    .join(', ')
}

function summarizeExploration(entries: readonly PiToolBlockEntry[]): string {
  const counts: Record<string, number> = {}
  for (const entry of entries) {
    const kind = entry.normalized.kind
    const bucket = kind === 'grep' || kind === 'glob' || kind === 'websearch' ? 'search' : kind === 'webfetch' ? 'fetch' : 'read'
    counts[bucket] = (counts[bucket] ?? 0) + 1
  }
  const parts = Object.entries(counts).map(([name, count]) =>
    count === 1 ? `1 ${name}` : name === 'search' || name === 'fetch' ? `${count} ${name}es` : `${count} ${name}s`,
  )
  return `Explored: ${parts.join(', ')}`
}

function formatExplorationItem(entry: PiToolBlockEntry, cwd?: string): string {
  const { kind, input, label } = entry.normalized
  if (kind === 'read') {
    const path = typeof input.path === 'string' ? formatDisplayPath(input.path, cwd) : label
    const offset = typeof input.offset === 'number' ? input.offset : undefined
    const limit = typeof input.limit === 'number' ? input.limit : undefined
    const range =
      offset !== undefined || limit !== undefined
        ? `:${offset ?? 1}-${limit ? (offset ?? 1) + limit - 1 : ''}`
        : ''
    return `→ Read ${path}${range}`
  }
  if (kind === 'glob') {
    const pattern = typeof input.pattern === 'string' ? input.pattern : label
    const path = typeof input.path === 'string' ? ` in ${formatDisplayPath(input.path, cwd)}` : ''
    return `✱ Glob "${pattern}"${path}`
  }
  if (kind === 'grep') {
    const pattern = typeof input.pattern === 'string' ? input.pattern : label
    const path = typeof input.path === 'string' ? ` in ${formatDisplayPath(input.path, cwd)}` : ''
    return `✱ Grep "${pattern}"${path}`
  }
  if (kind === 'webfetch') {
    const url = typeof input.url === 'string' ? input.url : label
    return `% WebFetch ${url}`
  }
  const query = typeof input.query === 'string' ? input.query : label
  return `◈ Web Search "${query}"`
}

/** Builds normalized Pi tool-block details + plain-text fallback summary for transcript persistence. */
export function buildPiToolBlockPayload(
  provider: ProviderId,
  toolCalls: readonly RecordedToolCall[],
  planEntries: readonly PlanEntry[],
  cwd?: string,
): { content: string; details: PiToolBlockDetails } {
  const tools: PiToolBlockEntry[] = toolCalls.map((call) => ({
    id: call.id,
    normalized: normalizeAcpToolCall(call, cwd),
    ...(call.status ? { status: call.status } : {}),
    ...(call.output ? { output: call.output } : {}),
    ...(call.isError ? { isError: true } : {}),
    ...(call.diffs ? { diffs: call.diffs } : {}),
  }))
  const todos = normalizePlanTodos(planEntries)
  const summaryLines: string[] = []
  for (const entry of tools) {
    if (entry.normalized.kind === 'shell') {
      const cmd = typeof entry.normalized.input.command === 'string' ? entry.normalized.input.command : entry.normalized.label
      summaryLines.push(`$ ${cmd}`)
      if (entry.output) summaryLines.push(entry.output.slice(0, 600))
    } else if (EXPLORATION_KINDS.has(entry.normalized.kind)) {
      summaryLines.push(formatExplorationItem(entry, cwd))
    } else if (entry.normalized.kind === 'write') {
      summaryLines.push(`# Wrote ${entry.normalized.label}`)
    } else if (entry.normalized.kind === 'edit') {
      summaryLines.push(`← Edit ${entry.normalized.label}`)
    } else {
      const args = formatPrimitiveArgs(entry.normalized.input)
      summaryLines.push(`✓ ${entry.normalized.toolName}${args ? ` ${args}` : ''}`)
      if (entry.output) summaryLines.push(entry.output.slice(0, 400))
    }
  }
  if (todos.length > 0) {
    summaryLines.push('# Todos')
    for (const todo of todos) {
      const mark = todo.status === 'completed' ? '[✓]' : todo.status === 'in_progress' ? '[•]' : todo.status === 'cancelled' ? '[-]' : '[ ]'
      summaryLines.push(`${mark} ${todo.content}`)
    }
  }
  return {
    content: summaryLines.join('\n'),
    details: {
      provider,
      ...(cwd ? { cwd } : {}),
      tools,
      ...(todos.length > 0 ? { todos } : {}),
    },
  }
}

/** Formats live streaming widget lines displayed above Pi's prompt while an ACP turn runs tools. */
export function formatPiLiveActivityWidget(
  tools: readonly PiToolBlockEntry[],
  todos: readonly NormalizedTodo[],
  cwd?: string,
): string[] {
  const lines: string[] = []
  const visibleTools = tools.slice(-6)
  for (const entry of visibleTools) {
    const running = entry.status !== 'completed' && entry.status !== 'failed'
    const icon = running ? '⠋' : entry.isError ? '✗' : '✓'
    if (entry.normalized.kind === 'shell') {
      const cmd = typeof entry.normalized.input.command === 'string' ? entry.normalized.input.command : entry.normalized.label
      lines.push(`${icon} $ ${truncateLine(cmd, 88)}`)
    } else if (EXPLORATION_KINDS.has(entry.normalized.kind)) {
      lines.push(`${running ? '⠋' : '→'} ${truncateLine(formatExplorationItem(entry, cwd).replace(/^[→✱%◈]\s*/, ''), 88)}`)
    } else if (entry.normalized.kind === 'write') {
      lines.push(`${icon} Wrote ${truncateLine(entry.normalized.label, 84)}`)
    } else if (entry.normalized.kind === 'edit') {
      lines.push(`${icon} Edit ${truncateLine(entry.normalized.label, 84)}`)
    } else {
      const args = formatPrimitiveArgs(entry.normalized.input)
      lines.push(`${icon} ${truncateLine(`${entry.normalized.toolName}${args ? ` ${args}` : ''}`, 88)}`)
    }
  }
  if (todos.length > 0) {
    const done = todos.filter((t) => t.status === 'completed').length
    const active = todos.find((t) => t.status === 'in_progress')
    lines.push(`Todos (${done}/${todos.length})${active ? `: ${truncateLine(active.content, 64)}` : ''}`)
  }
  return lines
}

/**
 * Native Pi custom message renderer for ACP tool calls & todos.
 * Styled to match Pi's built-in `ToolExecutionComponent` and OpenCode's native shell/exploration/tool cards.
 */
export function renderPiToolBlocksMessage(
  message: PiCustomMessage<PiToolBlockDetails>,
  options: PiMessageRenderOptions,
  theme: PiTheme,
): PiComponent | undefined {
  const details = message.details
  if (!details || (!details.tools?.length && !details.todos?.length)) return undefined

  const padX = Math.max(1, options.outputPad || 1)
  const expandHintText = options.keyHint
    ? options.keyHint('app.tools.expand', 'to expand')
    : theme.fg('dim', 'Ctrl+O to expand')

  return {
    invalidate() {
      // Stateless render from immutable message details.
    },
    render(width: number): string[] {
      const safeWidth = Math.max(24, Math.floor(width))
      const innerWidth = Math.max(16, safeWidth - padX * 2)
      const indent = ' '.repeat(padX)
      const lines: string[] = []
      const tools = details.tools ?? []

      if (tools.length > 1) {
        const summary = summarizeToolsLine(tools)
        if (summary) {
          lines.push(`${indent}${theme.fg('muted', truncateLine(`- ${summary}`, innerWidth))}`)
          lines.push('')
        }
      }

      // Group adjacent exploration calls (`read`, `glob`, `grep`, `webfetch`, `websearch`) together.
      let idx = 0
      while (idx < tools.length) {
        const current = tools[idx]!
        if (EXPLORATION_KINDS.has(current.normalized.kind)) {
          const group: PiToolBlockEntry[] = [current]
          while (idx + 1 < tools.length && EXPLORATION_KINDS.has(tools[idx + 1]!.normalized.kind)) {
            idx += 1
            group.push(tools[idx]!)
          }
          if (group.length > 1) {
            lines.push(`${indent}${theme.fg('muted', truncateLine(`→ ${summarizeExploration(group)}`, innerWidth))}`)
          }
          for (const item of group) {
            const row = formatExplorationItem(item, details.cwd)
            const color = item.isError ? 'error' : 'muted'
            lines.push(`${indent}${theme.fg(color, truncateLine(row, innerWidth))}`)
            if (options.expanded && item.output) {
              for (const outLine of wrapPlainText(item.output, innerWidth - 2).slice(0, 20)) {
                lines.push(`${indent}  ${theme.fg('toolOutput', outLine)}`)
              }
            }
          }
          lines.push('')
          idx += 1
          continue
        }

        if (current.normalized.kind === 'shell') {
          const bgName = current.isError ? 'toolErrorBg' : 'toolSuccessBg'
          const bg = (s: string) => theme.bg(bgName, s)
          const command =
            typeof current.normalized.input.command === 'string'
              ? current.normalized.input.command
              : current.normalized.label
          const workdir =
            typeof current.normalized.input.workdir === 'string'
              ? formatDisplayPath(current.normalized.input.workdir, details.cwd)
              : undefined
          const cmdPrefix = workdir && workdir !== '.' ? `cd ${workdir} && ` : ''
          const headerLines = wrapPlainText(`$ ${cmdPrefix}${command}`, innerWidth)
          const shownHeader = options.expanded ? headerLines : headerLines.slice(0, 2)

          lines.push(padBackgroundLine('', safeWidth, padX, bg))
          for (const h of shownHeader) {
            lines.push(padBackgroundLine(theme.fg('toolTitle', theme.bold(h)), safeWidth, padX, bg))
          }
          const rawOutput = (current.output ?? '').trim()
          if (rawOutput) {
            lines.push(padBackgroundLine('', safeWidth, padX, bg))
            const outLines = wrapPlainText(rawOutput, innerWidth)
            const visible = options.expanded ? outLines : outLines.slice(0, SHELL_PREVIEW_LINES)
            const hidden = outLines.length - visible.length
            for (const o of visible) {
              lines.push(padBackgroundLine(theme.fg('toolOutput', o), safeWidth, padX, bg))
            }
            if (hidden > 0) {
              lines.push(
                padBackgroundLine(
                  `${theme.fg('muted', `... (${hidden} more line${hidden === 1 ? '' : 's'}, `)}${expandHintText}${theme.fg('muted', ')')}`,
                  safeWidth,
                  padX,
                  bg,
                ),
              )
            }
          }
          lines.push(padBackgroundLine('', safeWidth, padX, bg))
          lines.push('')
          idx += 1
          continue
        }

        if (current.normalized.kind === 'edit' || current.normalized.kind === 'write') {
          const bgName = current.isError ? 'toolErrorBg' : 'toolSuccessBg'
          const bg = (s: string) => theme.bg(bgName, s)
          const verb = current.normalized.kind === 'write' ? '# Wrote' : '← Edit'
          lines.push(padBackgroundLine('', safeWidth, padX, bg))
          lines.push(
            padBackgroundLine(
              theme.fg('toolTitle', theme.bold(truncateLine(`${verb} ${current.normalized.label}`, innerWidth))),
              safeWidth,
              padX,
              bg,
            ),
          )
          const diffBody = current.diffs?.length
            ? current.diffs.flatMap((d) => {
                const body: string[] = []
                if (d.oldText) body.push(...d.oldText.split(/\r?\n/).slice(0, 8).map((l) => `- ${l}`))
                if (d.newText) body.push(...d.newText.split(/\r?\n/).slice(0, 8).map((l) => `+ ${l}`))
                return body
              })
            : options.expanded && current.output
              ? wrapPlainText(current.output, innerWidth).slice(0, 20)
              : []
          if (diffBody.length > 0) {
            lines.push(padBackgroundLine('', safeWidth, padX, bg))
            for (const line of diffBody) {
              const color = line.startsWith('+ ') ? 'success' : line.startsWith('- ') ? 'error' : 'toolOutput'
              lines.push(padBackgroundLine(theme.fg(color, truncateLine(line, innerWidth)), safeWidth, padX, bg))
            }
          }
          lines.push(padBackgroundLine('', safeWidth, padX, bg))
          lines.push('')
          idx += 1
          continue
        }

        // Generic / MCP / subagent tool row (`✓ toolName [key=val, ...]`)
        const icon = current.isError ? '✗' : '✓'
        const args = formatPrimitiveArgs(current.normalized.input)
        const titleColor = current.isError ? 'error' : 'muted'
        lines.push(
          `${indent}${theme.fg(titleColor, truncateLine(`${icon} ${current.normalized.toolName}${args ? ` ${args}` : ''}`, innerWidth))}`,
        )
        if (options.expanded && current.output) {
          const outLines = wrapPlainText(current.output.trim(), innerWidth - 2)
          const visible = outLines.slice(0, GENERIC_PREVIEW_LINES * 4)
          for (const line of visible) {
            lines.push(`${indent}  ${theme.fg('toolOutput', line)}`)
          }
        }
        lines.push('')
        idx += 1
      }

      if (details.todos && details.todos.length > 0) {
        const bg = (s: string) => theme.bg('toolSuccessBg', s)
        lines.push(padBackgroundLine('', safeWidth, padX, bg))
        lines.push(padBackgroundLine(theme.fg('toolTitle', theme.bold('# Todos')), safeWidth, padX, bg))
        for (const todo of details.todos) {
          const mark =
            todo.status === 'completed'
              ? '[✓]'
              : todo.status === 'in_progress'
                ? '[•]'
                : todo.status === 'cancelled'
                  ? '[-]'
                  : '[ ]'
          const color = todo.status === 'completed' ? 'muted' : todo.status === 'in_progress' ? 'accent' : 'toolOutput'
          lines.push(padBackgroundLine(theme.fg(color, truncateLine(`${mark} ${todo.content}`, innerWidth)), safeWidth, padX, bg))
        }
        lines.push(padBackgroundLine('', safeWidth, padX, bg))
      }

      while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
      return lines
    },
  }
}
