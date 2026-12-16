import type {
  LanguageModelV3,
  LanguageModelV3CallOptions,
  LanguageModelV3Prompt,
  LanguageModelV3StreamPart,
  LanguageModelV3StreamResult,
  LanguageModelV3Usage,
} from '@ai-sdk/provider'
import type { PermissionDecision, PermissionMode, PermissionPrompt, ProviderId, TurnEvent, TurnResult } from '../core/types.ts'

export const HEADER_SESSION_ID = 'x-agent-bridge-session-id'
export const HEADER_REQUEST_KIND = 'x-agent-bridge-kind'

export interface AcpLanguageModelRunner {
  run(input: {
    provider: ProviderId
    modelId: string
    prompt: string
    effort?: string
    openCodeSessionId?: string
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
}

const EMPTY_USAGE: LanguageModelV3Usage = {
  inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: undefined, text: undefined, reasoning: undefined },
}

/**
 * Extracts the prompt text for an ACP turn from AI SDK V3 messages.
 * For multi-turn primary conversations on an existing warm ACP session, sends the latest
 * user message; for cold/utility prompts (such as title generation), includes system context too.
 */
export function extractPromptText(prompt: LanguageModelV3Prompt, includeSystem: boolean): string {
  const systemParts: string[] = []
  let lastUser = ''

  for (const message of prompt) {
    if (message.role === 'system') {
      if (typeof message.content === 'string' && message.content.trim()) {
        systemParts.push(message.content.trim())
      }
      continue
    }
    if (message.role === 'user') {
      const pieces: string[] = []
      for (const part of message.content) {
        if (part.type === 'text' && part.text) {
          pieces.push(part.text)
        } else if (part.type === 'file') {
          pieces.push(`[Attached file${part.filename ? `: ${part.filename}` : ''} (${part.mediaType})]`)
        }
      }
      const joined = pieces.join('\n').trim()
      if (joined) lastUser = joined
    }
  }

  if (includeSystem && systemParts.length > 0 && lastUser) {
    return `${systemParts.join('\n\n')}\n\n${lastUser}`
  }
  return lastUser || systemParts.join('\n\n')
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
      const kind = headers[HEADER_REQUEST_KIND] ?? 'primary'
      const effort = readEffortOption(options.providerOptions, config.providerId)
      const promptText = extractPromptText(options.prompt, kind !== 'primary')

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

          const seenTools = new Set<string>()

          const emit = (event: TurnEvent) => {
            if (cancelled) return
            if (event.type === 'thought') {
              const id = ensureBlock('reasoning')
              controller.enqueue({ type: 'reasoning-delta', id, delta: event.text })
              return
            }
            if (event.type === 'tool_call') {
              const key = `${event.toolCallId}:${event.status ?? ''}`
              if (seenTools.has(key)) return
              seenTools.add(key)
              const id = ensureBlock('reasoning')
              const suffix = event.status ? ` (${event.status})` : ''
              controller.enqueue({ type: 'reasoning-delta', id, delta: `\n[ACP tool] ${event.title}${suffix}\n` })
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
              ...(effort ? { effort } : {}),
              ...(openCodeSessionId ? { openCodeSessionId } : {}),
              kind,
              signal,
              onEvent: emit,
            })
            .then(
              (result) => {
                if (cancelled) return
                closeBlock()
                controller.enqueue({
                  type: 'finish',
                  finishReason: {
                    unified: result.stopReason === 'cancelled' ? 'other' : 'stop',
                    raw: result.stopReason,
                  },
                  usage: EMPTY_USAGE,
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
