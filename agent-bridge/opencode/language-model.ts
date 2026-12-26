import type {
  LanguageModelV3,
  LanguageModelV3CallOptions,
  LanguageModelV3Prompt,
  LanguageModelV3StreamPart,
  LanguageModelV3StreamResult,
  LanguageModelV3Usage,
} from '@ai-sdk/provider'
import {
  hasReadyToolInput,
  normalizeAcpToolCall,
  normalizePlanTodos,
  type AcpToolSnapshot,
} from '../core/tool-normalize.ts'
import type {
  PermissionDecision,
  PermissionMode,
  PermissionPrompt,
  PromptImage,
  ProviderId,
  TurnEvent,
  TurnResult,
  TurnUsage,
} from '../core/types.ts'

export const HEADER_SESSION_ID = 'x-agent-bridge-session-id'
export const HEADER_REQUEST_KIND = 'x-agent-bridge-kind'
export const HEADER_AGENT_ID = 'x-agent-bridge-agent-id'

export interface AcpLanguageModelRunner {
  run(input: {
    provider: ProviderId
    modelId: string
    prompt: string
    /** Optional prior-conversation recap used only when starting a cold ACP session mid-thread. */
    coldPrompt?: string
    images?: readonly PromptImage[]
    effort?: string
    openCodeSessionId?: string
    openCodeAgentId?: string
    kind: string
    signal: AbortSignal
    onEvent: (event: TurnEvent) => void
  }): Promise<TurnResult>
}

export interface AcpLanguageModelOptions {
  providerId: string
  provider: ProviderId
  modelId: string
  runner: AcpLanguageModelRunner
  /** Optional workspace directory for omitting redundant workdir prefixes on native `shell` cards. */
  cwd?: string
}

const EMPTY_USAGE: LanguageModelV3Usage = {
  inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: undefined, text: undefined, reasoning: undefined },
}

function toOpenCodeUsage(usage: TurnUsage | undefined): LanguageModelV3Usage {
  if (!usage) return EMPTY_USAGE
  const inputTotal = usage.inputTokens
  const cacheRead = usage.cachedReadTokens
  const cacheWrite = usage.cachedWriteTokens
  const noCache =
    inputTotal !== undefined
      ? Math.max(0, inputTotal - (cacheRead ?? 0) - (cacheWrite ?? 0))
      : undefined
  const outputTotal = usage.outputTokens
  const reasoning = usage.thoughtTokens
  const text =
    outputTotal !== undefined && reasoning !== undefined
      ? Math.max(0, outputTotal - reasoning)
      : outputTotal
  return {
    inputTokens: {
      total: inputTotal,
      noCache,
      cacheRead,
      cacheWrite,
    },
    outputTokens: {
      total: outputTotal,
      text,
      reasoning,
    },
  }
}

function normalizeImageData(data: unknown, mediaType: string, filename?: string): PromptImage | undefined {
  if (!mediaType.startsWith('image/')) return undefined
  if (data instanceof Uint8Array) {
    return {
      data: Buffer.from(data).toString('base64'),
      mimeType: mediaType,
      ...(filename ? { filename } : {}),
    }
  }
  if (typeof data === 'string' && data.trim()) {
    const trimmed = data.trim()
    const match = /^data:([^;,]+);base64,([\s\S]+)$/.exec(trimmed)
    if (match?.[2]) {
      return {
        data: match[2].trim(),
        mimeType: match[1] || mediaType,
        ...(filename ? { filename } : {}),
      }
    }
    if (!/^https?:\/\//i.test(trimmed)) {
      return { data: trimmed, mimeType: mediaType, ...(filename ? { filename } : {}) }
    }
  }
  return undefined
}

/**
 * Extracts prompt text and image attachments from AI SDK V3 messages.
 * For multi-turn primary conversations on an existing warm ACP session, sends the latest
 * user message; for cold/utility prompts (such as title generation), includes system context too.
 */
export function extractPromptContent(
  prompt: LanguageModelV3Prompt,
  includeSystem: boolean,
): { text: string; images: PromptImage[] } {
  const systemParts: string[] = []
  let lastUser = ''
  let lastImages: PromptImage[] = []

  for (const message of prompt) {
    if (message.role === 'system') {
      if (typeof message.content === 'string' && message.content.trim()) {
        systemParts.push(message.content.trim())
      }
      continue
    }
    if (message.role === 'user') {
      const pieces: string[] = []
      const images: PromptImage[] = []
      for (const part of message.content) {
        if (part.type === 'text' && part.text) {
          pieces.push(part.text)
        } else if (part.type === 'file') {
          const img = normalizeImageData(part.data, part.mediaType, part.filename)
          if (img) {
            images.push(img)
          } else {
            pieces.push(`[Attached file${part.filename ? `: ${part.filename}` : ''} (${part.mediaType})]`)
          }
        }
      }
      const joined = pieces.join('\n').trim()
      if (joined || images.length > 0) {
        lastUser = joined
        lastImages = images
      }
    }
  }

  const text =
    includeSystem && systemParts.length > 0 && lastUser
      ? `${systemParts.join('\n\n')}\n\n${lastUser}`
      : lastUser || systemParts.join('\n\n') || (lastImages.length > 0 ? 'Analyze the attached image(s).' : '')
  return { text, images: lastImages }
}

export function extractPromptText(prompt: LanguageModelV3Prompt, includeSystem: boolean): string {
  return extractPromptContent(prompt, includeSystem).text
}

const MAX_COLD_RECAP_CHARS = 12_000

/**
 * Builds a bounded recap of prior user/assistant turns when a brand-new ACP session starts
 * mid-conversation (e.g. after `opencode --continue`, plugin reload, or idle eviction),
 * so short follow-ups like `"continue please"` keep full conversation context.
 */
export function buildColdSessionPrompt(prompt: LanguageModelV3Prompt, latestUserText: string): string | undefined {
  const turns: { role: 'user' | 'assistant'; text: string }[] = []
  for (const message of prompt) {
    if (message.role !== 'user' && message.role !== 'assistant') continue
    const pieces: string[] = []
    for (const part of message.content) {
      if (part.type === 'text' && part.text.trim()) {
        pieces.push(part.text.trim())
      }
    }
    const text = pieces.join('\n').trim()
    if (text) turns.push({ role: message.role, text })
  }
  // Only build a recap when there is at least one earlier message before the latest user turn.
  if (turns.length < 2) return undefined
  const prior = turns.slice(0, -1).slice(-8)
  const lines: string[] = [
    '<previous_conversation_context>',
    'This ACP session was freshly opened on an existing conversation. Here is the recent conversation history before the latest user message:',
  ]
  let used = 0
  for (const item of prior) {
    const snippet = item.text.length > 2_000 ? `${item.text.slice(0, 2_000)}…` : item.text
    const entry = `${item.role === 'user' ? 'User' : 'Assistant'}: ${snippet}`
    if (used + entry.length > MAX_COLD_RECAP_CHARS) break
    lines.push(entry)
    used += entry.length
  }
  lines.push('</previous_conversation_context>', '', latestUserText)
  return lines.join('\n')
}

function readEffortOption(
  providerOptions: LanguageModelV3CallOptions['providerOptions'],
  providerId: string,
): string | undefined {
  const scoped = providerOptions?.[providerId]
  if (!scoped || typeof scoped !== 'object') return undefined
  const value = (scoped as Record<string, unknown>).effort ?? (scoped as Record<string, unknown>).reasoningEffort
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

/**
 * Maps ACP `stopReason` values to AI SDK V3 `finishReason.unified`.
 * OpenCode v2 throws `Session.StepFailedError: The provider response ended with an unknown finish reason`
 * when a provider emits `unified: 'other'`, so cancelled/aborted/vendor-specific values map safely.
 */
export function mapAcpFinishReason(stopReason: string): {
  unified: 'stop' | 'length' | 'content-filter'
  raw: string
} {
  const raw = (stopReason || 'end_turn').trim()
  const lower = raw.toLowerCase()
  if (lower === 'max_tokens' || lower === 'max_turn_requests' || lower === 'length') {
    return { unified: 'length', raw }
  }
  if (lower === 'refusal' || lower === 'content_filter' || lower === 'content-filter') {
    return { unified: 'content-filter', raw }
  }
  return { unified: 'stop', raw }
}

/**
 * AI SDK V3 LanguageModel backed directly by unmodified `agy acp` or `kiro-cli acp`.
 * OpenCode renders reasoning, tool progress, and streamed text natively in its chat UI
 * while the vendor CLI executes its own ACP runtime and tools.
 */
export function createAcpLanguageModel(config: AcpLanguageModelOptions): LanguageModelV3 {
  return {
    specificationVersion: 'v3',
    provider: config.providerId,
    modelId: config.modelId,
    supportedUrls: {},

    async doGenerate(): Promise<never> {
      throw new Error(`${config.providerId} ACP models use streaming`)
    },

    async doStream(options: LanguageModelV3CallOptions): Promise<LanguageModelV3StreamResult> {
      const abort = new AbortController()
      const signal = options.abortSignal ? AbortSignal.any([abort.signal, options.abortSignal]) : abort.signal
      const headers = options.headers ?? {}
      const openCodeSessionId = headers[HEADER_SESSION_ID]
      const openCodeAgentId = headers[HEADER_AGENT_ID]
      const kind = headers[HEADER_REQUEST_KIND] ?? 'primary'
      const effort = readEffortOption(options.providerOptions, config.providerId)
      const { text: promptText, images } = extractPromptContent(options.prompt, kind !== 'primary')
      const coldPrompt = kind === 'primary' ? buildColdSessionPrompt(options.prompt, promptText) : undefined

      let cancelled = false
      let task: Promise<void> | undefined

      const stream = new ReadableStream<LanguageModelV3StreamPart>({
        start(controller) {
          controller.enqueue({ type: 'stream-start', warnings: [] })

          let openBlock: { kind: 'text' | 'reasoning'; id: string } | undefined
          let blockSeq = 0

          const closeBlock = () => {
            if (!openBlock) return
            controller.enqueue({
              type: openBlock.kind === 'text' ? 'text-end' : 'reasoning-end',
              id: openBlock.id,
            })
            openBlock = undefined
          }

          const ensureBlock = (nextKind: 'text' | 'reasoning'): string => {
            if (openBlock?.kind === nextKind) return openBlock.id
            closeBlock()
            const id = `${config.provider}-${++blockSeq}`
            openBlock = { kind: nextKind, id }
            controller.enqueue({ type: nextKind === 'text' ? 'text-start' : 'reasoning-start', id })
            return id
          }

          interface ToolStreamState {
            emitted: boolean
            settled: boolean
            toolName?: string
            snapshot: AcpToolSnapshot
            lastOutput?: string
            isError?: boolean
          }

          const activeTools = new Map<string, ToolStreamState>()
          let planSeq = 0
          let lastPlanFingerprint = ''

          const emitToolCall = (toolCallId: string, state: ToolStreamState) => {
            if (state.emitted) return
            closeBlock()
            const normalized = normalizeAcpToolCall(state.snapshot, config.cwd)
            state.emitted = true
            state.toolName = normalized.toolName
            controller.enqueue({
              type: 'tool-call',
              toolCallId,
              toolName: normalized.toolName,
              input: JSON.stringify(normalized.input),
              providerExecuted: true,
            })
          }

          const settleTool = (toolCallId: string, output: string | undefined, isError: boolean) => {
            const state = activeTools.get(toolCallId)
            if (!state || state.settled) return
            if (!state.emitted) emitToolCall(toolCallId, state)
            state.settled = true
            const text = output?.trim() || (isError ? 'Tool call failed' : 'Completed')
            controller.enqueue({
              type: 'tool-result',
              toolCallId,
              toolName: state.toolName ?? 'tool',
              // OpenCode's `ToolResultValue.make` preserves `{ type: 'text', value }` verbatim for unquoted multiline output.
              result: isError ? text : { type: 'text', value: text },
              ...(isError ? { isError: true } : {}),
            })
          }

          const emit = (event: TurnEvent) => {
            if (cancelled) return
            if (event.type === 'thought') {
              const id = ensureBlock('reasoning')
              controller.enqueue({ type: 'reasoning-delta', id, delta: event.text })
              return
            }
            if (event.type === 'plan') {
              const todos = normalizePlanTodos(event.entries)
              if (todos.length === 0) return
              const fingerprint = JSON.stringify(todos)
              if (fingerprint === lastPlanFingerprint) return
              lastPlanFingerprint = fingerprint
              closeBlock()
              const planCallId = `${config.provider}-plan-${++planSeq}`
              controller.enqueue({
                type: 'tool-call',
                toolCallId: planCallId,
                toolName: 'todowrite',
                input: JSON.stringify({ todos }),
                providerExecuted: true,
              })
              controller.enqueue({
                type: 'tool-result',
                toolCallId: planCallId,
                toolName: 'todowrite',
                result: { type: 'text', value: `Updated ${todos.length} todo${todos.length === 1 ? '' : 's'}` },
              })
              return
            }
            if (event.type === 'tool_call') {
              const prev = activeTools.get(event.toolCallId)
              const snapshot: AcpToolSnapshot = {
                ...(event.name || prev?.snapshot.name ? { name: event.name ?? prev?.snapshot.name } : {}),
                title: event.title || prev?.snapshot.title || 'Tool call',
                ...(event.kind || prev?.snapshot.kind ? { kind: event.kind ?? prev?.snapshot.kind } : {}),
                ...(event.status || prev?.snapshot.status ? { status: event.status ?? prev?.snapshot.status } : {}),
                ...(event.input || prev?.snapshot.input ? { input: event.input ?? prev?.snapshot.input } : {}),
                ...(event.locations || prev?.snapshot.locations
                  ? { locations: event.locations ?? prev?.snapshot.locations }
                  : {}),
                ...(event.diffs || prev?.snapshot.diffs ? { diffs: event.diffs ?? prev?.snapshot.diffs } : {}),
                ...(event.output || prev?.snapshot.output ? { output: event.output ?? prev?.snapshot.output } : {}),
                ...(event.isError || prev?.snapshot.isError ? { isError: true } : {}),
              }
              const state: ToolStreamState = prev ?? { emitted: false, settled: false, snapshot }
              state.snapshot = snapshot
              activeTools.set(event.toolCallId, state)

              if (event.output) state.lastOutput = event.output
              if (event.isError) state.isError = true

              if (!state.emitted && hasReadyToolInput(snapshot)) {
                emitToolCall(event.toolCallId, state)
              }
              if (event.status === 'completed' || event.status === 'failed') {
                settleTool(event.toolCallId, state.lastOutput, Boolean(state.isError || event.status === 'failed'))
              }
              return
            }
            if (event.type === 'text') {
              const id = ensureBlock('text')
              controller.enqueue({ type: 'text-delta', id, delta: event.text })
            }
          }

          task = config.runner
            .run({
              provider: config.provider,
              modelId: config.modelId,
              prompt: promptText,
              ...(coldPrompt ? { coldPrompt } : {}),
              ...(images.length > 0 ? { images } : {}),
              ...(effort ? { effort } : {}),
              ...(openCodeSessionId ? { openCodeSessionId } : {}),
              ...(openCodeAgentId ? { openCodeAgentId } : {}),
              kind,
              signal,
              onEvent: emit,
            })
            .then(
              (result) => {
                if (cancelled) return
                closeBlock()
                for (const [toolCallId, state] of activeTools) {
                  if (!state.settled) {
                    settleTool(toolCallId, state.lastOutput, Boolean(state.isError))
                  }
                }
                controller.enqueue({
                  type: 'finish',
                  finishReason: mapAcpFinishReason(result.stopReason),
                  usage: toOpenCodeUsage(result.usage),
                })
                controller.close()
              },
              (error: unknown) => {
                if (cancelled) return
                closeBlock()
                controller.enqueue({ type: 'error', error })
                controller.close()
              },
            )
        },
        cancel() {
          cancelled = true
          abort.abort()
          return task
        },
      })

      return { stream }
    },
  }
}

export type PermissionHandler = (prompt: PermissionPrompt) => Promise<PermissionDecision>
export type BridgePermissionState = {
  permissionMode: PermissionMode
  kiroAgent?: string
}
