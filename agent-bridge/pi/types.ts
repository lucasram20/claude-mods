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
}

export interface PiExtensionContext {
  ui: PiUIContext
  hasUI: boolean
  cwd: string
  signal: AbortSignal | undefined
}

export interface PiTextContent {
  type: 'text'
  text: string
}

export interface PiToolResult<TDetails = unknown> {
  content: PiTextContent[]
  details?: TDetails
  isError?: boolean
}

export type PiToolUpdateCallback<TDetails = unknown> = (partial: PiToolResult<TDetails>) => void

export interface PiToolDefinition {
  name: string
  label: string
  description: string
  promptSnippet?: string
  promptGuidelines?: string[]
  parameters: Record<string, unknown>
  execute(
    toolCallId: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: PiToolUpdateCallback | undefined,
    ctx: PiExtensionContext,
  ): Promise<PiToolResult>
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

export interface PiExtensionAPI {
  on(event: 'session_shutdown', handler: () => Promise<void> | void): () => void
  registerTool(tool: PiToolDefinition): void
  registerCommand(name: string, options: PiCommandOptions): void
  sendMessage<T = unknown>(
    message: PiCustomMessage<T>,
    options?: { triggerTurn?: boolean; deliverAs?: 'steer' | 'followUp' | 'nextTurn' },
  ): void
}
