/**
 * Minimal structural types matching `@earendil-works/pi-coding-agent` v1.8 ExtensionAPI.
 * Declared locally so `tsc` typechecks `pi/` with zero extra npm dependencies on CI runners.
 */

export interface PiDialogOptions {
  signal?: AbortSignal
  timeout?: number
  blockedKind?: 'permission' | 'question' | string
}

export interface PiUIContext {
  select(title: string, options: string[], opts?: PiDialogOptions): Promise<string | undefined>
  confirm(title: string, message: string, opts?: PiDialogOptions): Promise<boolean>
  input(title: string, placeholder?: string, opts?: PiDialogOptions): Promise<string | undefined>
  notify(message: string, type?: 'info' | 'warning' | 'error'): void
  setStatus(key: string, text: string | undefined): void
  setWidget?(key: string, content: string[] | undefined): void
}

export interface PiTheme {
  fg(color: string, text: string): string
  bg(color: string, text: string): string
  bold(text: string): string
  italic?(text: string): string
}

export interface PiComponent {
  render(width: number): string[]
  invalidate(): void
}

export interface PiMessageRenderOptions {
  expanded: boolean
  outputPad: number
  keyHint?: (action: string, description: string) => string
  keyText?: (action: string) => string
}

export type PiMessageRenderer<T = unknown> = (
  message: PiCustomMessage<T>,
  options: PiMessageRenderOptions,
  theme: PiTheme,
) => PiComponent | undefined

export interface PiExtensionContext {
  ui: PiUIContext
  hasUI: boolean
  cwd: string
  signal: AbortSignal | undefined
}

export interface PiCommandOptions {
  description?: string
  handler: (args: string, ctx: PiExtensionContext) => Promise<void> | void
}

export interface PiCustomMessage<T = unknown> {
  customType: string
  content: string
  display: boolean
  details?: T
}

export interface PiModelCost {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

export type PiThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'

export type PiThinkingLevelMap = Partial<Record<PiThinkingLevel, string | null>>

export interface PiProviderModelConfig {
  id: string
  name: string
  api?: string
  baseUrl?: string
  reasoning: boolean
  thinkingLevelMap?: PiThinkingLevelMap
  input: ('text' | 'image')[]
  cost: PiModelCost
  contextWindow: number
  maxTokens: number
}

export interface PiOAuthCredentials {
  refresh: string
  access: string
  expires: number
  [key: string]: unknown
}

export interface PiOAuthLoginCallbacks {
  onAuth(info: { url: string; instructions?: string }): void
  onDeviceCode(info: { verificationUri: string; userCode: string; expiresIn?: number; instructions?: string }): void
  onPrompt(prompt: { message: string; placeholder?: string; allowEmpty?: boolean }): Promise<string>
  onProgress?(message: string): void
  signal?: AbortSignal
}

export interface PiTranscriptMessage {
  role: string
  content: unknown
}

export interface PiTranscriptContext {
  systemPrompt?: string
  messages: readonly PiTranscriptMessage[]
}

export interface PiSimpleStreamOptions {
  signal?: AbortSignal
  reasoning?: string
  sessionId?: string
  apiKey?: string
}

export interface PiUsage {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  totalTokens: number
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number }
}

export type PiContentBlock =
  | { type: 'text'; text: string }
  | { type: 'thinking'; thinking: string }

export interface PiAssistantMessage {
  role: 'assistant'
  content: PiContentBlock[]
  api: string
  provider: string
  model: string
  usage: PiUsage
  stopReason: 'pending' | 'stop' | 'length' | 'toolUse' | 'error' | 'aborted'
  errorMessage?: string
  timestamp: number
  durationMs?: number
}

export type PiAssistantMessageEvent =
  | { type: 'start'; partial: PiAssistantMessage }
  | { type: 'text_start'; contentIndex: number; partial: PiAssistantMessage }
  | { type: 'text_delta'; contentIndex: number; delta: string; partial: PiAssistantMessage }
  | { type: 'text_end'; contentIndex: number; content: string; partial: PiAssistantMessage }
  | { type: 'thinking_start'; contentIndex: number; partial: PiAssistantMessage }
  | { type: 'thinking_delta'; contentIndex: number; delta: string; partial: PiAssistantMessage }
  | { type: 'thinking_end'; contentIndex: number; content: string; partial: PiAssistantMessage }
  | { type: 'done'; reason: 'stop' | 'length' | 'toolUse'; message: PiAssistantMessage }
  | { type: 'error'; reason: 'aborted' | 'error'; error: PiAssistantMessage }

export interface PiAssistantMessageEventStream extends AsyncIterable<PiAssistantMessageEvent> {
  push(event: PiAssistantMessageEvent): void
  end(result?: PiAssistantMessage): void
  result(): Promise<PiAssistantMessage>
}

export interface PiModelRef {
  id: string
  api: string
  provider: string
  reasoning?: boolean
  thinkingLevelMap?: PiThinkingLevelMap
}

export interface PiProviderConfig {
  name?: string
  baseUrl?: string
  apiKey?: string
  api?: string
  models?: PiProviderModelConfig[]
  refreshModels?: () => Promise<PiProviderModelConfig[]>
  streamSimple?: (
    model: PiModelRef,
    context: PiTranscriptContext,
    options?: PiSimpleStreamOptions,
  ) => PiAssistantMessageEventStream
  oauth?: {
    name: string
    isSubscription?: boolean
    login(callbacks: PiOAuthLoginCallbacks): Promise<PiOAuthCredentials>
    refreshToken(credentials: PiOAuthCredentials, signal: AbortSignal): Promise<PiOAuthCredentials>
    getApiKey(credentials: PiOAuthCredentials): string
  }
}

export interface PiExtensionAPI {
  on(event: 'session_start', handler: (event: { reason?: string }, ctx: PiExtensionContext) => Promise<void> | void): () => void
  on(event: 'session_shutdown', handler: () => Promise<void> | void): () => void
  registerCommand(name: string, options: PiCommandOptions): void
  registerProvider(name: string, config: PiProviderConfig): void
  registerMessageRenderer?<T = unknown>(customType: string, renderer: PiMessageRenderer<T>): void
  sendMessage<T = unknown>(
    message: PiCustomMessage<T>,
    options?: { triggerTurn?: boolean; deliverAs?: 'steer' | 'followUp' | 'nextTurn' },
  ): void
}
