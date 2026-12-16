import { pickPermissionDecision } from '../core/permissions.ts'
import type { AntigravityProvider } from '../core/providers/antigravity.ts'
import type { KiroLoginOptions, KiroProvider } from '../core/providers/kiro.ts'
import type { PermissionDecision, PermissionPrompt } from '../core/types.ts'
import type { PiExtensionContext } from './types.ts'

const STATUS_KEY = 'agent-bridge'

export function createPiPermissionHandler(
  ctx: PiExtensionContext,
  signal?: AbortSignal,
): (prompt: PermissionPrompt) => Promise<PermissionDecision> {
  return async (prompt) => {
    if (signal?.aborted) return { outcome: 'cancelled' }
    if (!ctx.hasUI) {
      // Non-interactive print/JSON modes cannot prompt the user; fail closed.
      return pickPermissionDecision('deny', prompt)
    }

    const choices: { label: string; optionId: string; rememberForSession?: boolean }[] = prompt.options.map((opt) => ({
      label: opt.warning ? `${opt.name} — ${opt.warning}` : opt.name,
      optionId: opt.optionId,
    }))

    const allowOnce = prompt.options.find((opt) => opt.kind === 'allow_once')
    if (allowOnce && !prompt.isUserQuestion && !prompt.isTurnReview) {
      choices.push({
        label: `Allow for rest of session (${prompt.sessionId})`,
        optionId: allowOnce.optionId,
        rememberForSession: true,
      })
    }

    if (choices.length === 0) return { outcome: 'cancelled' }

    const providerLabel = prompt.provider === 'antigravity' ? 'Antigravity' : 'Kiro'
    const title = prompt.detail && prompt.detail !== prompt.title
      ? `${providerLabel}: ${prompt.title}\n${prompt.detail}`
      : `${providerLabel}: ${prompt.title}`

    const picked = await ctx.ui.select(
      title,
      choices.map((entry) => entry.label),
      {
        signal,
        blockedKind: prompt.isUserQuestion ? 'question' : 'permission',
      },
    )

    if (!picked) return { outcome: 'cancelled' }
    const match = choices.find((entry) => entry.label === picked)
    if (!match) return { outcome: 'cancelled' }
    return {
      outcome: 'selected',
      optionId: match.optionId,
      ...(match.rememberForSession ? { rememberForSession: true } : {}),
    }
  }
}

export async function runPiAntigravityLogin(
  antigravity: Pick<AntigravityProvider, 'status' | 'loginStart' | 'loginSubmit' | 'resetLogin'>,
  ctx: PiExtensionContext,
  showMessage: (text: string) => void,
  openUrl: (url: string) => Promise<void>,
): Promise<void> {
  const status = await antigravity.status()
  if (!status.installed) {
    const message = `${status.issue ?? 'Google Antigravity CLI (`agy`) is not installed.'} Install it from https://antigravity.google/docs/install.`
    ctx.ui.notify(message, 'error')
    showMessage(message)
    return
  }
  if (status.signedIn) {
    const message = `Already signed in to Google Antigravity (isolated profile: ${status.profileDir ?? 'default'}).`
    ctx.ui.notify(message, 'info')
    showMessage(message)
    return
  }

  ctx.ui.setStatus(STATUS_KEY, 'Antigravity: starting sign-in...')
  let url: string
  try {
    url = (await antigravity.loginStart()).url
  } catch (error) {
    ctx.ui.setStatus(STATUS_KEY, undefined)
    const message = `Antigravity sign-in could not start: ${(error as Error).message}`
    ctx.ui.notify(message, 'error')
    showMessage(message)
    return
  }

  await openUrl(url).catch(() => undefined)
  showMessage(
    `Google Antigravity sign-in (isolated profile):\nOpen this link in your browser if it did not open automatically:\n${url}`,
  )

  if (!ctx.hasUI) {
    ctx.ui.setStatus(STATUS_KEY, undefined)
    showMessage('Interactive UI is unavailable. Run `agy_login_submit` with the authorization code.')
    return
  }

  ctx.ui.setStatus(STATUS_KEY, 'Antigravity: waiting for authorization code...')
  try {
    const code = await ctx.ui.input(
      'Google Antigravity authorization code (isolated profile)',
      'Paste the authorization code or redirect URL',
      { signal: ctx.signal, blockedKind: 'question' },
    )
    if (!code || !code.trim()) {
      await antigravity.resetLogin()
      ctx.ui.notify('Google Antigravity sign-in cancelled.', 'warning')
      showMessage('Google Antigravity sign-in was cancelled.')
      return
    }
    const result = await antigravity.loginSubmit(code)
    if (result.ok) {
      ctx.ui.notify('Signed in to Google Antigravity (isolated profile).', 'info')
      showMessage('Signed in to Google Antigravity (isolated profile).')
    } else {
      const message = `Antigravity sign-in failed: ${result.error ?? 'agy did not say why.'} Run /agy-login to try again.`
      ctx.ui.notify(message, 'error')
      showMessage(message)
    }
  } finally {
    ctx.ui.setStatus(STATUS_KEY, undefined)
  }
}

export async function runPiKiroLogin(
  kiro: Pick<KiroProvider, 'status' | 'loginStart' | 'resetLogin'>,
  ctx: PiExtensionContext,
  showMessage: (text: string) => void,
  openUrl: (url: string) => Promise<void>,
  options?: KiroLoginOptions,
): Promise<void> {
  const status = await kiro.status()
  if (!status.installed) {
    const message = `${status.issue ?? 'Kiro CLI (`kiro-cli`) is not installed.'} Install it from https://kiro.dev/cli.`
    ctx.ui.notify(message, 'error')
    showMessage(message)
    return
  }
  if (status.signedIn) {
    const message = `Already signed in to Kiro${status.account ? ` (${status.account})` : ''}.`
    ctx.ui.notify(message, 'info')
    showMessage(message)
    return
  }

  ctx.ui.setStatus(STATUS_KEY, 'Kiro: starting device-flow sign-in...')
  try {
    const flow = await kiro.loginStart(options)
    if (flow.url) await openUrl(flow.url).catch(() => undefined)
    ctx.ui.notify(flow.instructions, 'info')
    showMessage(flow.instructions)
    ctx.ui.setStatus(STATUS_KEY, 'Kiro: waiting for browser authorization...')

    const result = await flow.wait
    if (result.ok) {
      ctx.ui.notify('Signed in to Kiro.', 'info')
      showMessage('Signed in to Kiro.')
    } else {
      const message = `Kiro sign-in failed: ${result.error ?? 'kiro-cli did not say why.'} Run /kiro-login to try again.`
      ctx.ui.notify(message, 'error')
      showMessage(message)
    }
  } catch (error) {
    await kiro.resetLogin()
    const message = `Kiro sign-in failed: ${(error as Error).message}`
    ctx.ui.notify(message, 'error')
    showMessage(message)
  } finally {
    ctx.ui.setStatus(STATUS_KEY, undefined)
  }
}
