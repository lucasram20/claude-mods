import { pickPermissionDecision } from '../core/permissions.ts'
import type { PermissionDecision, PermissionPrompt } from '../core/types.ts'

export interface OpenCodeFormOption {
  value: string
  label: string
  description?: string
}

export interface OpenCodePermissionBridgeHost {
  /** Native OpenCode permission check for tool calls (respects the user's OpenCode permission rules). */
  assertPermission?: (input: {
    action: string
    resources: string[]
    metadata?: Record<string, unknown>
  }) => Promise<void>
  /** Creates a single-choice OpenCode form and returns its ID. */
  createChoiceForm: (input: {
    title: string
    description: string
    options: OpenCodeFormOption[]
  }) => Promise<string>
  /** Reads the state of a choice form. */
  getFormState: (formID: string) => Promise<'pending' | { choice: string } | { cancelled: true }>
  /** Cancels a timed-out or aborted form. */
  cancelForm: (formID: string, message: string) => Promise<void>
}

export interface PermissionBridgeWaits {
  formMs: number
  pollMs: number
}

// Wait up to 15 minutes on interactive forms (e.g. Kiro turn_approval diffs on long tasks)
// so stepping away does not prematurely cancel a completed turn.
const DEFAULT_WAITS: PermissionBridgeWaits = { formMs: 900_000, pollMs: 500 }
const SESSION_APPROVE_PREFIX = 'session::'

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Maps ACP permission kinds onto OpenCode's native permission action names so OpenCode's own
 * Build / Plan / custom `opencode.json` rules apply automatically to Antigravity, Kiro, Claude, and Codex.
 */
export function mapOpenCodePermissionAction(prompt: PermissionPrompt): string {
  if (prompt.isTurnReview) return 'edit'
  switch (prompt.kind.toLowerCase()) {
    case 'edit':
    case 'write':
    case 'delete':
    case 'move':
      return 'edit'
    case 'execute':
      return 'bash'
    case 'read':
    case 'search':
    case 'list':
    case 'think':
      return 'read'
    case 'fetch':
      return 'webfetch'
    default:
      return `${prompt.provider}.${prompt.kind}`
  }
}

/**
 * Bridges an ACP `session/request_permission` prompt to OpenCode:
 * - Tool approvals AND Kiro `turn_approval` reviews route through OpenCode's native
 *   `ctx.permission.assert`, so the user's own OpenCode allow/ask/deny rules apply directly
 *   (and never stall mid-turn on an invisible `session.form` during streaming).
 * - Antigravity/Codex user questions and Kiro persistent-only (`allow_always`) grants fall back
 *   to an interactive OpenCode choice form.
 */
export function createOpenCodePermissionHandler(
  host: OpenCodePermissionBridgeHost,
  options: { signal?: AbortSignal; waits?: Partial<PermissionBridgeWaits> } = {},
): (prompt: PermissionPrompt) => Promise<PermissionDecision> {
  const waits = { ...DEFAULT_WAITS, ...options.waits }

  return async (prompt) => {
    if (options.signal?.aborted) return { outcome: 'cancelled' }

    const canUseNativeAssert =
      Boolean(host.assertPermission) &&
      !prompt.isUserQuestion &&
      (prompt.provider !== 'kiro' || prompt.options.some((opt) => opt.kind === 'allow_once'))

    if (canUseNativeAssert && host.assertPermission) {
      const resources =
        prompt.files && prompt.files.length > 0
          ? [...prompt.files]
          : [prompt.command ?? prompt.detail ?? prompt.title]
      try {
        await host.assertPermission({
          action: mapOpenCodePermissionAction(prompt),
          resources,
          metadata: {
            provider: prompt.provider,
            sessionId: prompt.sessionId,
            title: prompt.title,
            ...(prompt.isTurnReview ? { turnReview: true } : {}),
            ...(prompt.detail ? { detail: prompt.detail } : {}),
            ...(prompt.command ? { command: prompt.command } : {}),
          },
        })
        return pickPermissionDecision('allow', prompt)
      } catch {
        return pickPermissionDecision('deny', prompt)
      }
    }

    const choices: OpenCodeFormOption[] = prompt.options.map((opt) => ({
      value: opt.optionId,
      label: opt.name,
      ...(opt.warning ? { description: opt.warning } : {}),
    }))

    const allowOnce = prompt.options.find((opt) => opt.kind === 'allow_once')
    if (allowOnce && !prompt.isUserQuestion && !prompt.isTurnReview) {
      choices.push({
        value: `${SESSION_APPROVE_PREFIX}${allowOnce.optionId}`,
        label: 'Allow for rest of this ACP session',
        description: `Auto-approves future requests in ${prompt.sessionId} using one-time grants`,
      })
    }

    if (choices.length === 0) return { outcome: 'cancelled' }

    const providerLabel =
      prompt.provider === 'antigravity'
        ? 'Antigravity'
        : prompt.provider === 'kiro'
          ? 'Kiro'
          : prompt.provider === 'claude'
            ? 'Claude Code'
            : 'Codex'
    const formID = await host.createChoiceForm({
      title: `${providerLabel}: ${prompt.title}`,
      description: prompt.detail ?? prompt.title,
      options: choices,
    })

    const deadline = Date.now() + waits.formMs
    for (;;) {
      if (options.signal?.aborted) {
        await host.cancelForm(formID, 'The ACP turn was cancelled.').catch(() => undefined)
        return { outcome: 'cancelled' }
      }
      let state: 'pending' | { choice: string } | { cancelled: true } = 'pending'
      try {
        state = await host.getFormState(formID)
      } catch {
        // Ignore transient poll errors while the form remains active.
        state = 'pending'
      }
      if (typeof state !== 'string') {
        if ('cancelled' in state) return { outcome: 'cancelled' }
        if (state.choice.startsWith(SESSION_APPROVE_PREFIX)) {
          return {
            outcome: 'selected',
            optionId: state.choice.slice(SESSION_APPROVE_PREFIX.length),
            rememberForSession: true,
          }
        }
        return { outcome: 'selected', optionId: state.choice }
      }
      if (Date.now() >= deadline) {
        await host.cancelForm(formID, 'Permission prompt timed out.').catch(() => undefined)
        return { outcome: 'cancelled' }
      }
      await sleep(waits.pollMs)
    }
  }
}
