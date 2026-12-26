import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { existsSync } from 'node:fs'
import { BRIDGE_VERSION, type AgentBridge } from '../core/bridge.ts'
import type { PermissionMode, PromptImage, ProviderId, TurnEvent, TurnResult } from '../core/types.ts'

export const DEFAULT_CODEX_BRIDGE_HOST = '127.0.0.1'
export const DEFAULT_CODEX_BRIDGE_PORT = 18765
export const CODEX_SHIM_LOCAL_API_KEY = 'agent-bridge-local'

export interface CodexAcpBridgeServerOptions {
  host?: string
  port?: number
  defaultCwd?: string
  permissionMode?: PermissionMode
}

export interface RunningCodexAcpBridgeServer {
  readonly server: Server
  readonly host: string
  readonly port: number
  readonly baseUrl: string
  close(): Promise<void>
}

interface ParsedModelRoute {
  provider: 'antigravity' | 'kiro' | 'claude'
  modelId: string
}

/**
 * Resolves a model string from `codex-shim` into the target ACP/CLI provider and model ID.
 * Supports `agy-acp/<id>`, `kiro-acp/<id>`, `claude-acp/<id>` (and slug forms `agy-acp-<id>` / `kiro-acp-<id>`).
 */
export function resolveCodexBridgeModel(raw: string): ParsedModelRoute | undefined {
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  if (trimmed.startsWith('agy-acp/')) return { provider: 'antigravity', modelId: trimmed.slice('agy-acp/'.length) }
  if (trimmed.startsWith('kiro-acp/')) return { provider: 'kiro', modelId: trimmed.slice('kiro-acp/'.length) }
  if (trimmed.startsWith('claude-acp/')) return { provider: 'claude', modelId: trimmed.slice('claude-acp/'.length) }
  if (trimmed.startsWith('agy-acp-')) return { provider: 'antigravity', modelId: trimmed.slice('agy-acp-'.length) }
  if (trimmed.startsWith('kiro-acp-')) return { provider: 'kiro', modelId: trimmed.slice('kiro-acp-'.length) }
  if (trimmed.startsWith('claude-acp-')) return { provider: 'claude', modelId: trimmed.slice('claude-acp-'.length) }
  return undefined
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function parseDataUrlImage(url: string): PromptImage | undefined {
  const match = /^data:([^;,]+);base64,([\s\S]+)$/i.exec(url.trim())
  if (!match?.[1] || !match[2] || !match[1].toLowerCase().startsWith('image/')) return undefined
  return { mimeType: match[1].trim(), data: match[2].trim() }
}

/** Extracts Codex's `<cwd>...</cwd>` environment tag when present so ACP runs in the exact workspace. */
export function extractCodexWorkspaceCwd(body: Record<string, unknown>, fallbackCwd: string): string {
  const candidates: string[] = []
  if (typeof body.instructions === 'string') candidates.push(body.instructions)
  const scanContent = (content: unknown) => {
    if (typeof content === 'string') {
      candidates.push(content)
    } else if (Array.isArray(content)) {
      for (const item of content) {
        if (typeof item === 'string') candidates.push(item)
        else {
          const rec = asRecord(item)
          if (typeof rec?.text === 'string') candidates.push(rec.text)
          if (rec?.content !== undefined) scanContent(rec.content)
        }
      }
    }
  }
  scanContent(body.input)
  scanContent(body.messages)
  for (const text of candidates) {
    const match = /<cwd>\s*([^<\r\n]+?)\s*<\/cwd>/i.exec(text)
    if (match?.[1]) {
      const dir = match[1].trim()
      if (dir && existsSync(dir)) return dir
    }
  }
  return fallbackCwd
}

function extractPartsFromContent(content: unknown): { text: string; images: PromptImage[] } {
  if (typeof content === 'string') return { text: content.trim(), images: [] }
  if (!Array.isArray(content)) return { text: '', images: [] }
  const textParts: string[] = []
  const images: PromptImage[] = []
  for (const part of content) {
    if (typeof part === 'string') {
      if (part.trim()) textParts.push(part.trim())
      continue
    }
    const rec = asRecord(part)
    if (!rec) continue
    const type = typeof rec.type === 'string' ? rec.type : ''
    if (type === 'input_text' || type === 'text' || type === 'output_text') {
      if (typeof rec.text === 'string' && rec.text.trim()) textParts.push(rec.text.trim())
    } else if (type === 'input_image' || type === 'image_url') {
      const rawUrl =
        typeof rec.image_url === 'string'
          ? rec.image_url
          : typeof asRecord(rec.image_url)?.url === 'string'
            ? String(asRecord(rec.image_url)?.url)
            : typeof rec.url === 'string'
              ? rec.url
              : ''
      if (rawUrl) {
        const img = parseDataUrlImage(rawUrl)
        if (img) images.push(img)
      }
    }
  }
  return { text: textParts.join('\n').trim(), images }
}

/** Extracts the latest user turn (text + base64 images) from an OpenAI Responses or Chat Completions body. */
export function extractCodexRequestPrompt(body: Record<string, unknown>): {
  prompt: string
  images: PromptImage[]
  effort?: string
} {
  const reasoning = asRecord(body.reasoning)
  const effort =
    (typeof reasoning?.effort === 'string' && reasoning.effort.trim()) ||
    (typeof body.reasoning_effort === 'string' && body.reasoning_effort.trim()) ||
    undefined

  let lastUserText = ''
  let lastImages: PromptImage[] = []

  if (typeof body.input === 'string' && body.input.trim()) {
    lastUserText = body.input.trim()
  } else if (Array.isArray(body.input)) {
    for (const item of body.input) {
      if (typeof item === 'string' && item.trim()) {
        lastUserText = item.trim()
        lastImages = []
        continue
      }
      const rec = asRecord(item)
      if (!rec) continue
      if (rec.role === 'user') {
        const extracted = extractPartsFromContent(rec.content)
        // Skip Codex's pure environment_context / AGENTS preamble when a later user message exists.
        if (extracted.text || extracted.images.length > 0) {
          const isOnlyEnvContext =
            extracted.images.length === 0 &&
            /^<(?:environment_context|permissions instructions|INSTRUCTIONS)\b/i.test(extracted.text)
          if (!isOnlyEnvContext || !lastUserText) {
            lastUserText = extracted.text
            lastImages = extracted.images
          }
        }
      } else if (rec.type === 'function_call_output' && typeof rec.output === 'string' && rec.output.trim()) {
        lastUserText = rec.output.trim()
      }
    }
  } else if (Array.isArray(body.messages)) {
    for (const item of body.messages) {
      const rec = asRecord(item)
      if (!rec || rec.role !== 'user') continue
      const extracted = extractPartsFromContent(rec.content)
      if (extracted.text || extracted.images.length > 0) {
        lastUserText = extracted.text
        lastImages = extracted.images
      }
    }
  }

  const prompt = lastUserText || (lastImages.length > 0 ? 'Analyze the attached image(s).' : '')
  return { prompt, images: lastImages, ...(effort ? { effort } : {}) }
}

function readJsonBody(req: IncomingMessage, maxBytes = 32 * 1024 * 1024): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    req.on('data', (chunk: Buffer) => {
      total += chunk.length
      if (total > maxBytes) {
        reject(new Error('Request body too large.'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim()
        const parsed = raw ? (JSON.parse(raw) as unknown) : {}
        const rec = asRecord(parsed)
        if (!rec) {
          reject(new Error('Expected a JSON object body.'))
          return
        }
        resolve(rec)
      } catch (error) {
        reject(error instanceof Error ? error : new Error('Invalid JSON body.'))
      }
    })
    req.on('error', reject)
  })
}

function writeJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
  })
  res.end(body)
}

function writeSse(res: ServerResponse, event: string | undefined, data: unknown): void {
  if (res.writableEnded || res.destroyed) return
  if (event) res.write(`event: ${event}\n`)
  res.write(`data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`)
}

function toResponsesUsage(result: TurnResult) {
  const input = result.usage?.inputTokens ?? 0
  const output = result.usage?.outputTokens ?? 0
  const total = result.usage?.totalTokens ?? input + output
  return {
    input_tokens: input,
    input_tokens_details: { cached_tokens: result.usage?.cachedReadTokens ?? 0 },
    output_tokens: output,
    output_tokens_details: { reasoning_tokens: result.usage?.thoughtTokens ?? 0 },
    total_tokens: total,
  }
}

/**
 * Local loopback OpenAI Responses + Chat Completions server backed strictly by unmodified
 * `agy acp` (isolated profile), `kiro-cli acp --agent-engine=v3`, and `claude` via `core/bridge.ts`.
 * Lets `codex-shim` expose Antigravity and Kiro ACP models natively inside Codex CLI/Desktop
 * while keeping all auth inside the official vendor CLIs and running in `host` permission mode.
 */
export function startCodexAcpBridgeServer(
  bridge: AgentBridge,
  options: CodexAcpBridgeServerOptions = {},
): Promise<RunningCodexAcpBridgeServer> {
  const host = options.host ?? DEFAULT_CODEX_BRIDGE_HOST
  const requestedPort = options.port ?? DEFAULT_CODEX_BRIDGE_PORT
  const defaultCwd = options.defaultCwd ?? process.cwd()
  const permissionMode: PermissionMode = options.permissionMode ?? 'host'

  // Maps `prompt_cache_key` or `previous_response_id` -> warm ACP bridge session ID.
  const boundSessions = new Map<string, string>()
  let seq = 1

  const providerTarget = (provider: 'antigravity' | 'kiro' | 'claude') =>
    provider === 'antigravity' ? bridge.antigravity : provider === 'kiro' ? bridge.kiro : bridge.claude

  const resolveExistingSession = (
    body: Record<string, unknown>,
    provider: ProviderId,
    cwd: string,
  ): { key?: string; sessionId?: string } => {
    const prevId = typeof body.previous_response_id === 'string' && body.previous_response_id.trim()
      ? body.previous_response_id.trim()
      : undefined
    if (prevId) {
      const fromPrev = boundSessions.get(`resp:${prevId}:${provider}`)
      if (fromPrev) return { key: `resp:${prevId}:${provider}`, sessionId: fromPrev }
    }
    const cacheKey =
      typeof body.prompt_cache_key === 'string' && body.prompt_cache_key.trim()
        ? body.prompt_cache_key.trim()
        : undefined
    if (cacheKey) {
      const key = `cache:${cacheKey}:${provider}:${cwd}`
      return { key, sessionId: boundSessions.get(key) }
    }
    return {}
  }

  const handleModels = async (_req: IncomingMessage, res: ServerResponse) => {
    const [agy, kiro] = await Promise.all([
      bridge.antigravity.status().catch(() => undefined),
      bridge.kiro.status().catch(() => undefined),
    ])
    const now = Math.floor(Date.now() / 1000)
    const data: Record<string, unknown>[] = []
    if (agy?.signedIn) {
      for (const model of agy.models ?? []) {
        data.push({ id: `agy-acp/${model.id}`, object: 'model', created: now, owned_by: 'agent-bridge-agy' })
      }
    }
    if (kiro?.signedIn) {
      for (const model of kiro.models ?? []) {
        data.push({ id: `kiro-acp/${model.id}`, object: 'model', created: now, owned_by: 'agent-bridge-kiro' })
      }
    }
    writeJson(res, 200, { object: 'list', data })
  }

  const handleResponses = async (req: IncomingMessage, res: ServerResponse) => {
    let body: Record<string, unknown>
    try {
      body = await readJsonBody(req)
    } catch (error) {
      writeJson(res, 400, { error: { message: (error as Error).message, type: 'invalid_request_error' } })
      return
    }

    const rawModel = typeof body.model === 'string' ? body.model : ''
    const route = resolveCodexBridgeModel(rawModel)
    if (!route) {
      writeJson(res, 404, {
        error: {
          message: `Unknown Agent Bridge model "${rawModel}". Expected agy-acp/<model> or kiro-acp/<model>.`,
          type: 'invalid_request_error',
        },
      })
      return
    }

    const { prompt, images, effort } = extractCodexRequestPrompt(body)
    if (!prompt) {
      writeJson(res, 400, { error: { message: 'Missing user prompt in input.', type: 'invalid_request_error' } })
      return
    }

    const cwd = extractCodexWorkspaceCwd(body, defaultCwd)
    const stream = body.stream !== false
    const responseId = `resp_ab_${Date.now()}_${seq++}`
    const createdAt = Math.floor(Date.now() / 1000)
    const { key: cacheKey, sessionId: existingSessionId } = resolveExistingSession(body, route.provider, cwd)

    const abort = new AbortController()
    res.once('close', () => {
      if (!res.writableEnded) abort.abort()
    })

    const target = providerTarget(route.provider)
    const runWithRecovery = async (onEvent?: (event: TurnEvent) => void): Promise<TurnResult> => {
      const invoke = (sessionId: string | undefined) =>
        target.runTurn({
          prompt,
          ...(images.length > 0 ? { images } : {}),
          cwd,
          model: route.modelId,
          ...(effort ? { effort } : {}),
          ...(sessionId ? { sessionId } : {}),
          permissionMode,
          signal: abort.signal,
          ...(onEvent ? { onEvent } : {}),
        })
      try {
        return await invoke(existingSessionId)
      } catch (error) {
        if (existingSessionId && /is not active/i.test((error as Error).message) && !abort.signal.aborted) {
          if (cacheKey && boundSessions.get(cacheKey) === existingSessionId) boundSessions.delete(cacheKey)
          return await invoke(undefined)
        }
        throw error
      }
    }

    if (!stream) {
      try {
        const result = await runWithRecovery()
        boundSessions.set(`resp:${responseId}:${route.provider}`, result.sessionId)
        if (cacheKey) boundSessions.set(cacheKey, result.sessionId)
        const output: Record<string, unknown>[] = []
        if (result.thoughts) {
          output.push({
            id: `rs_${responseId}`,
            type: 'reasoning',
            status: 'completed',
            summary: [{ type: 'summary_text', text: result.thoughts }],
          })
        }
        output.push({
          id: `msg_${responseId}`,
          type: 'message',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: result.text, annotations: [] }],
        })
        writeJson(res, 200, {
          id: responseId,
          object: 'response',
          created_at: createdAt,
          status: 'completed',
          model: rawModel,
          output,
          output_text: result.text,
          usage: toResponsesUsage(result),
        })
      } catch (error) {
        if (cacheKey && existingSessionId && boundSessions.get(cacheKey) === existingSessionId) {
          boundSessions.delete(cacheKey)
        }
        writeJson(res, 502, { error: { message: (error as Error).message, type: 'server_error' } })
      }
      return
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    })

    const baseResp = {
      id: responseId,
      object: 'response',
      created_at: createdAt,
      status: 'in_progress',
      model: rawModel,
      output: [] as Record<string, unknown>[],
    }
    writeSse(res, 'response.created', { type: 'response.created', response: baseResp })
    writeSse(res, 'response.in_progress', { type: 'response.in_progress', response: baseResp })

    let outputIndex = 0
    let reasoningOpen = false
    let reasoningItemId = ''
    let reasoningOutputIndex = -1
    let reasoningText = ''
    let messageOpen = false
    let messageItemId = ''
    let messageOutputIndex = -1
    let messageText = ''

    const closeReasoning = () => {
      if (!reasoningOpen) return
      reasoningOpen = false
      writeSse(res, 'response.reasoning_summary_text.done', {
        type: 'response.reasoning_summary_text.done',
        item_id: reasoningItemId,
        output_index: reasoningOutputIndex,
        summary_index: 0,
        text: reasoningText,
      })
      writeSse(res, 'response.reasoning_summary_part.done', {
        type: 'response.reasoning_summary_part.done',
        item_id: reasoningItemId,
        output_index: reasoningOutputIndex,
        summary_index: 0,
        part: { type: 'summary_text', text: reasoningText },
      })
      writeSse(res, 'response.output_item.done', {
        type: 'response.output_item.done',
        output_index: reasoningOutputIndex,
        item: {
          id: reasoningItemId,
          type: 'reasoning',
          status: 'completed',
          summary: [{ type: 'summary_text', text: reasoningText }],
        },
      })
    }

    const ensureMessage = () => {
      if (messageOpen) return
      closeReasoning()
      messageOpen = true
      messageItemId = `msg_${responseId}`
      messageOutputIndex = outputIndex++
      writeSse(res, 'response.output_item.added', {
        type: 'response.output_item.added',
        output_index: messageOutputIndex,
        item: { id: messageItemId, type: 'message', role: 'assistant', status: 'in_progress', content: [] },
      })
      writeSse(res, 'response.content_part.added', {
        type: 'response.content_part.added',
        item_id: messageItemId,
        output_index: messageOutputIndex,
        content_index: 0,
        part: { type: 'output_text', text: '', annotations: [] },
      })
    }

    const onEvent = (event: TurnEvent) => {
      if (abort.signal.aborted) return
      if (event.type === 'thought') {
        if (!reasoningOpen && !messageOpen) {
          reasoningOpen = true
          reasoningItemId = `rs_${responseId}`
          reasoningOutputIndex = outputIndex++
          writeSse(res, 'response.output_item.added', {
            type: 'response.output_item.added',
            output_index: reasoningOutputIndex,
            item: { id: reasoningItemId, type: 'reasoning', status: 'in_progress', summary: [] },
          })
          writeSse(res, 'response.reasoning_summary_part.added', {
            type: 'response.reasoning_summary_part.added',
            item_id: reasoningItemId,
            output_index: reasoningOutputIndex,
            summary_index: 0,
            part: { type: 'summary_text', text: '' },
          })
        }
        if (reasoningOpen) {
          reasoningText += event.text
          writeSse(res, 'response.reasoning_summary_text.delta', {
            type: 'response.reasoning_summary_text.delta',
            item_id: reasoningItemId,
            output_index: reasoningOutputIndex,
            summary_index: 0,
            delta: event.text,
          })
        }
      } else if (event.type === 'text') {
        ensureMessage()
        messageText += event.text
        writeSse(res, 'response.output_text.delta', {
          type: 'response.output_text.delta',
          item_id: messageItemId,
          output_index: messageOutputIndex,
          content_index: 0,
          delta: event.text,
        })
      }
    }

    try {
      const result = await runWithRecovery(onEvent)
      boundSessions.set(`resp:${responseId}:${route.provider}`, result.sessionId)
      if (cacheKey) boundSessions.set(cacheKey, result.sessionId)

      closeReasoning()
      if (!messageOpen) {
        ensureMessage()
        if (result.text) {
          messageText = result.text
          writeSse(res, 'response.output_text.delta', {
            type: 'response.output_text.delta',
            item_id: messageItemId,
            output_index: messageOutputIndex,
            content_index: 0,
            delta: result.text,
          })
        }
      }
      writeSse(res, 'response.output_text.done', {
        type: 'response.output_text.done',
        item_id: messageItemId,
        output_index: messageOutputIndex,
        content_index: 0,
        text: messageText,
      })
      writeSse(res, 'response.content_part.done', {
        type: 'response.content_part.done',
        item_id: messageItemId,
        output_index: messageOutputIndex,
        content_index: 0,
        part: { type: 'output_text', text: messageText, annotations: [] },
      })
      const messageItem = {
        id: messageItemId,
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: messageText, annotations: [] }],
      }
      writeSse(res, 'response.output_item.done', {
        type: 'response.output_item.done',
        output_index: messageOutputIndex,
        item: messageItem,
      })

      const finalOutput: Record<string, unknown>[] = []
      if (reasoningItemId) {
        finalOutput.push({
          id: reasoningItemId,
          type: 'reasoning',
          status: 'completed',
          summary: [{ type: 'summary_text', text: reasoningText }],
        })
      }
      finalOutput.push(messageItem)

      writeSse(res, 'response.completed', {
        type: 'response.completed',
        response: {
          id: responseId,
          object: 'response',
          created_at: createdAt,
          status: 'completed',
          model: rawModel,
          output: finalOutput,
          output_text: messageText,
          usage: toResponsesUsage(result),
        },
      })
      res.end()
    } catch (error) {
      if (cacheKey && existingSessionId && boundSessions.get(cacheKey) === existingSessionId) {
        boundSessions.delete(cacheKey)
      }
      writeSse(res, 'error', {
        type: 'error',
        error: { message: (error as Error).message, type: 'server_error' },
      })
      res.end()
    }
  }

  const handleChatCompletions = async (req: IncomingMessage, res: ServerResponse) => {
    let body: Record<string, unknown>
    try {
      body = await readJsonBody(req)
    } catch (error) {
      writeJson(res, 400, { error: { message: (error as Error).message, type: 'invalid_request_error' } })
      return
    }
    const rawModel = typeof body.model === 'string' ? body.model : ''
    const route = resolveCodexBridgeModel(rawModel)
    if (!route) {
      writeJson(res, 404, {
        error: {
          message: `Unknown Agent Bridge model "${rawModel}". Expected agy-acp/<model> or kiro-acp/<model>.`,
          type: 'invalid_request_error',
        },
      })
      return
    }
    const { prompt, images, effort } = extractCodexRequestPrompt(body)
    if (!prompt) {
      writeJson(res, 400, { error: { message: 'Missing user prompt in messages.', type: 'invalid_request_error' } })
      return
    }
    const cwd = extractCodexWorkspaceCwd(body, defaultCwd)
    const stream = body.stream === true
    const id = `chatcmpl_ab_${Date.now()}_${seq++}`
    const created = Math.floor(Date.now() / 1000)
    const abort = new AbortController()
    res.once('close', () => {
      if (!res.writableEnded) abort.abort()
    })

    const target = providerTarget(route.provider)
    if (!stream) {
      try {
        const result = await target.runTurn({
          prompt,
          ...(images.length > 0 ? { images } : {}),
          cwd,
          model: route.modelId,
          ...(effort ? { effort } : {}),
          permissionMode,
          signal: abort.signal,
        })
        await target.closeSession(result.sessionId).catch(() => undefined)
        writeJson(res, 200, {
          id,
          object: 'chat.completion',
          created,
          model: rawModel,
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: result.text,
                ...(result.thoughts ? { reasoning_content: result.thoughts } : {}),
              },
              finish_reason: 'stop',
            },
          ],
          usage: {
            prompt_tokens: result.usage?.inputTokens ?? 0,
            completion_tokens: result.usage?.outputTokens ?? 0,
            total_tokens: result.usage?.totalTokens ?? 0,
          },
        })
      } catch (error) {
        writeJson(res, 502, { error: { message: (error as Error).message, type: 'server_error' } })
      }
      return
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    })
    try {
      const result = await target.runTurn({
        prompt,
        ...(images.length > 0 ? { images } : {}),
        cwd,
        model: route.modelId,
        ...(effort ? { effort } : {}),
        permissionMode,
        signal: abort.signal,
        onEvent: (event) => {
          if (event.type === 'thought') {
            writeSse(res, undefined, {
              id,
              object: 'chat.completion.chunk',
              created,
              model: rawModel,
              choices: [{ index: 0, delta: { reasoning_content: event.text }, finish_reason: null }],
            })
          } else if (event.type === 'text') {
            writeSse(res, undefined, {
              id,
              object: 'chat.completion.chunk',
              created,
              model: rawModel,
              choices: [{ index: 0, delta: { content: event.text }, finish_reason: null }],
            })
          }
        },
      })
      await target.closeSession(result.sessionId).catch(() => undefined)
      writeSse(res, undefined, {
        id,
        object: 'chat.completion.chunk',
        created,
        model: rawModel,
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      })
      writeSse(res, undefined, '[DONE]')
      res.end()
    } catch (error) {
      writeSse(res, undefined, { error: { message: (error as Error).message, type: 'server_error' } })
      writeSse(res, undefined, '[DONE]')
      res.end()
    }
  }

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', `http://${host}`)
    const method = (req.method ?? 'GET').toUpperCase()
    if (method === 'GET' && (url.pathname === '/health' || url.pathname === '/v1/health')) {
      writeJson(res, 200, {
        ok: true,
        service: 'agent-bridge-codex',
        version: BRIDGE_VERSION,
        providers: ['antigravity', 'kiro', 'claude'],
      })
      return
    }
    if (method === 'GET' && url.pathname === '/v1/models') {
      void handleModels(req, res)
      return
    }
    if (method === 'POST' && url.pathname === '/v1/responses') {
      void handleResponses(req, res)
      return
    }
    if (method === 'POST' && url.pathname === '/v1/chat/completions') {
      void handleChatCompletions(req, res)
      return
    }
    writeJson(res, 404, { error: { message: `Not found: ${method} ${url.pathname}`, type: 'invalid_request_error' } })
  })

  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(requestedPort, host, () => {
      server.removeListener('error', reject)
      const addr = server.address()
      const boundPort = typeof addr === 'object' && addr ? addr.port : requestedPort
      resolve({
        server,
        host,
        port: boundPort,
        baseUrl: `http://${host}:${boundPort}/v1`,
        async close() {
          await new Promise<void>((done) => server.close(() => done()))
          await bridge.closeAll()
        },
      })
    })
  })
}
