import type { PromptImage, TurnUsage } from '../core/types.ts'
import type {
  PiAssistantMessage,
  PiAssistantMessageEvent,
  PiAssistantMessageEventStream,
  PiModelRef,
  PiTranscriptContext,
  PiUsage,
} from './types.ts'

function emptyUsage(): PiUsage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  }
}

/**
 * Dependency-free implementation matching `@earendil-works/pi-ai`'s `AssistantMessageEventStream`,
 * so `streamSimple` works identically inside Pi and in offline `node:test` runs.
 */
export function createPiEventStream(): PiAssistantMessageEventStream {
  const queue: PiAssistantMessageEvent[] = []
  const waiting: ((result: IteratorResult<PiAssistantMessageEvent>) => void)[] = []
  let done = false
  let resolveFinal!: (message: PiAssistantMessage) => void
  const finalPromise = new Promise<PiAssistantMessage>((resolve) => {
    resolveFinal = resolve
  })
  const startedAt = Date.now()
  const startedMonotonic = performance.now()

  const stampDuration = (message: PiAssistantMessage) => {
    if (done || message.durationMs !== undefined || message.timestamp < startedAt) return
    message.durationMs = Math.max(0, Math.round(performance.now() - startedMonotonic))
  }

  return {
    push(event) {
      if (done) return
      if (event.type === 'done') {
        stampDuration(event.message)
        done = true
        resolveFinal(event.message)
      } else if (event.type === 'error') {
        stampDuration(event.error)
        done = true
        resolveFinal(event.error)
      }
      const nextWaiter = waiting.shift()
      if (nextWaiter) {
        nextWaiter({ value: event, done: false })
      } else {
        queue.push(event)
      }
    },
    end(result) {
      if (result) {
        stampDuration(result)
        resolveFinal(result)
      }
      done = true
      while (waiting.length > 0) {
        const waiter = waiting.shift()
        waiter?.({ value: undefined, done: true })
      }
    },
    async *[Symbol.asyncIterator]() {
      while (true) {
        if (queue.length > 0) {
          yield queue.shift()!
        } else if (done) {
          return
        } else {
          const next = await new Promise<IteratorResult<PiAssistantMessageEvent>>((resolve) => {
            waiting.push(resolve)
          })
          if (next.done) return
          yield next.value
        }
      }
    },
    result: () => finalPromise,
  }
}

export class PiEventWriter {
  readonly stream: PiAssistantMessageEventStream
  readonly message: PiAssistantMessage
  private open: { kind: 'text' | 'thinking'; index: number } | undefined
  private started = false
  private terminal = false

  constructor(model: PiModelRef) {
    this.stream = createPiEventStream()
    this.message = {
      role: 'assistant',
      content: [],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: emptyUsage(),
      stopReason: 'pending',
      timestamp: Date.now(),
    }
  }

  thinking(delta: string): void {
    if (!delta || this.terminal) return
    const index = this.ensureOpen('thinking')
    const block = this.message.content[index]
    if (block?.type === 'thinking') {
      block.thinking += delta
      this.stream.push({ type: 'thinking_delta', contentIndex: index, delta, partial: this.message })
    }
  }

  text(delta: string): void {
    if (!delta || this.terminal) return
    const index = this.ensureOpen('text')
    const block = this.message.content[index]
    if (block?.type === 'text') {
      block.text += delta
      this.stream.push({ type: 'text_delta', contentIndex: index, delta, partial: this.message })
    }
  }

  setUsage(usage: TurnUsage | undefined): void {
    if (!usage) return
    const input = usage.inputTokens ?? this.message.usage.input
    const output = usage.outputTokens ?? this.message.usage.output
    const cacheRead = usage.cachedReadTokens ?? this.message.usage.cacheRead
    const cacheWrite = usage.cachedWriteTokens ?? this.message.usage.cacheWrite
    const totalTokens = usage.totalTokens ?? input + output + cacheRead + cacheWrite
    this.message.usage = {
      ...this.message.usage,
      input,
      output,
      cacheRead,
      cacheWrite,
      totalTokens,
    }
  }

  done(reason: 'stop' | 'length' | 'toolUse' = 'stop'): void {
    if (this.terminal) return
    this.ensureStarted()
    if (this.message.content.length === 0) this.ensureOpen('text')
    this.closeOpen()
    this.terminal = true
    this.message.stopReason = reason
    this.stream.push({ type: 'done', reason, message: this.message })
    this.stream.end()
  }

  fail(cause: unknown, aborted = false): void {
    if (this.terminal) return
    this.closeOpen()
    this.terminal = true
    this.message.stopReason = aborted ? 'aborted' : 'error'
    this.message.errorMessage = cause instanceof Error ? cause.message : String(cause)
    this.stream.push({
      type: 'error',
      reason: aborted ? 'aborted' : 'error',
      error: this.message,
    })
    this.stream.end()
  }

  private ensureStarted(): void {
    if (this.started) return
    this.started = true
    this.stream.push({ type: 'start', partial: this.message })
  }

  private ensureOpen(kind: 'text' | 'thinking'): number {
    if (this.open?.kind === kind) return this.open.index
    this.closeOpen()
    this.ensureStarted()
    const index = this.message.content.length
    if (kind === 'text') {
      this.message.content.push({ type: 'text', text: '' })
      this.stream.push({ type: 'text_start', contentIndex: index, partial: this.message })
    } else {
      this.message.content.push({ type: 'thinking', thinking: '' })
      this.stream.push({ type: 'thinking_start', contentIndex: index, partial: this.message })
    }
    this.open = { kind, index }
    return index
  }

  private closeOpen(): void {
    if (!this.open) return
    const { kind, index } = this.open
    this.open = undefined
    const block = this.message.content[index]
    if (kind === 'text' && block?.type === 'text') {
      this.stream.push({ type: 'text_end', contentIndex: index, content: block.text, partial: this.message })
    } else if (kind === 'thinking' && block?.type === 'thinking') {
      this.stream.push({ type: 'thinking_end', contentIndex: index, content: block.thinking, partial: this.message })
    }
  }
}

/** Extracts the latest user message text and image attachments from Pi's transcript context. */
export function extractLatestPiUserInput(context: PiTranscriptContext): { text: string; images: PromptImage[] } {
  for (let i = context.messages.length - 1; i >= 0; i -= 1) {
    const msg = context.messages[i]
    if (!msg || msg.role !== 'user') continue
    if (typeof msg.content === 'string' && msg.content.trim()) return { text: msg.content.trim(), images: [] }
    if (Array.isArray(msg.content)) {
      const parts: string[] = []
      const images: PromptImage[] = []
      for (const entry of msg.content) {
        if (typeof entry === 'string') {
          parts.push(entry)
        } else if (entry && typeof entry === 'object') {
          const record = entry as { type?: string; text?: string; data?: string; mimeType?: string }
          if (record.type === 'text' && typeof record.text === 'string') {
            parts.push(record.text)
          } else if (
            record.type === 'image' &&
            typeof record.data === 'string' &&
            record.data.trim() &&
            typeof record.mimeType === 'string' &&
            record.mimeType.startsWith('image/')
          ) {
            const match = /^data:([^;,]+);base64,([\s\S]+)$/.exec(record.data.trim())
            images.push({
              data: match?.[2] ? match[2].trim() : record.data.trim(),
              mimeType: match?.[1] || record.mimeType,
            })
          }
        }
      }
      const joined = parts.join('\n').trim()
      if (joined || images.length > 0) {
        return { text: joined || 'Analyze the attached image(s).', images }
      }
    }
  }
  return { text: '', images: [] }
}

/** Extracts the latest user message text from Pi's transcript context. */
export function extractLatestPiUserPrompt(context: PiTranscriptContext): string {
  return extractLatestPiUserInput(context).text
}
