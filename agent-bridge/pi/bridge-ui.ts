import { pickPermissionDecision } from '../core/permissions.ts'
import type { AntigravityProvider } from '../core/providers/antigravity.ts'
import type { ClaudeLoginOptions, ClaudeProvider } from '../core/providers/claude.ts'
import type { CodexLoginOptions, CodexProvider } from '../core/providers/codex.ts'
import type { KiroLoginOptions, KiroProvider } from '../core/providers/kiro.ts'
import { PERMISSION_MODES, type PermissionDecision, type PermissionMode, type PermissionPrompt } from '../core/types.ts'
import type { PiExtensionContext } from './types.ts'

const STATUS_KEY = 'agent-bridge'

export function createPiPermissionHandler(
  ctx: PiExtensionContext | undefined,
  signal?: AbortSignal,
): (prompt: PermissionPrompt) => Promise<PermissionDecision> {
  return async (prompt) => {
    if (signal?.aborted) return { outcome: 'cancelled' }
    if (!ctx || !ctx.hasUI) {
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

    const providerLabel =
      prompt.provider === 'antigravity'
        ? 'Antigravity'
        : prompt.provider === 'kiro'
          ? 'Kiro'
          : prompt.provider === 'claude'
            ? 'Claude Code'
            : 'Codex'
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
  onSignedIn?: () => Promise<number>,
): Promise<void> {
  const status = await antigravity.status()
  if (!status.installed) {
    const message = `${status.issue ?? 'Google Antigravity CLI (`agy`) is not installed.'} Install it from https://antigravity.google/docs/install.`
    ctx.ui.notify(message, 'error')
    showMessage(message)
    return
  }
  if (status.signedIn) {
    const count = (await onSignedIn?.()) ?? status.models?.length ?? 0
    const message = `Already signed in to Google Antigravity (isolated profile: ${status.profileDir ?? '~/.agent-bridge/antigravity'}) — ${count} models available in /model under agy-acp.`
    ctx.ui.notify(message, 'info')
    showMessage(message)
    return
  }

  ctx.ui.setStatus(STATUS_KEY, 'Antigravity: starting isolated sign-in...')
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
    `Google Antigravity sign-in (isolated profile: ${status.profileDir ?? '~/.agent-bridge/antigravity'}):\nOpen this link in your browser if it did not open automatically:\n${url}`,
  )

  if (!ctx.hasUI) {
    ctx.ui.setStatus(STATUS_KEY, undefined)
    showMessage('Interactive Pi UI is unavailable. Run /agy-login in interactive TUI mode to paste the authorization code.')
    return
  }

  ctx.ui.setStatus(STATUS_KEY, 'Antigravity: paste authorization code...')
  try {
    const code = await ctx.ui.input(
      'Google Antigravity Sign-In (Isolated Profile) — paste authorization code',
      'Paste authorization code here...',
      { signal: ctx.signal, blockedKind: 'question' },
    )
    if (!code || !code.trim()) {
      await antigravity.resetLogin()
      ctx.ui.notify('Google Antigravity sign-in cancelled.', 'warning')
      showMessage('Google Antigravity sign-in was cancelled.')
      return
    }
    ctx.ui.setStatus(STATUS_KEY, 'Antigravity: completing sign-in & loading models...')
    const result = await antigravity.loginSubmit(code)
    if (result.ok) {
      const count = (await onSignedIn?.()) ?? 0
      const message = `Signed in to Google Antigravity (isolated profile). ${count} models are now in /model under agy-acp. You can close the Google browser tab.`
      ctx.ui.notify(message, 'info')
      showMessage(message)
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
  onSignedIn?: () => Promise<number>,
): Promise<void> {
  const status = await kiro.status()
  if (!status.installed) {
    const message = `${status.issue ?? 'Kiro CLI (`kiro-cli`) is not installed.'} Install it from https://kiro.dev/cli.`
    ctx.ui.notify(message, 'error')
    showMessage(message)
    return
  }
  if (status.signedIn) {
    const count = (await onSignedIn?.()) ?? status.models?.length ?? 0
    const message = `Using installed kiro-cli account (${status.account ?? 'signed in'}) — ${count} models available in /model under kiro-acp.`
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
    ctx.ui.setStatus(STATUS_KEY, flow.userCode ? `Kiro: enter code ${flow.userCode}` : 'Kiro: waiting for browser sign-in...')

    if (ctx.hasUI) {
      const proceed = await ctx.ui.confirm(
        'Kiro CLI Sign-In',
        `${flow.instructions}\n\nClick Confirm once you have authorized in the browser, or Cancel to abort.`,
        { signal: ctx.signal, blockedKind: 'question' },
      )
      if (!proceed) {
        await kiro.resetLogin()
        ctx.ui.notify('Kiro sign-in cancelled.', 'warning')
        showMessage('Kiro sign-in was cancelled.')
        return
      }
    }

    const result = await flow.wait
    if (result.ok) {
      const count = (await onSignedIn?.()) ?? 0
      const message = `Signed in to Kiro. ${count} models are now in /model under kiro-acp.`
      ctx.ui.notify(message, 'info')
      showMessage(message)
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

export async function runPiAntigravityLogout(
  antigravity: Pick<AntigravityProvider, 'logout' | 'profileDir'>,
  ctx: PiExtensionContext,
  showMessage: (text: string) => void,
  onSignedOut?: () => void,
): Promise<void> {
  if (ctx.hasUI) {
    const confirmed = await ctx.ui.confirm(
      'Disconnect Antigravity (Isolated Profile)',
      `Sign out of the isolated Antigravity profile (${antigravity.profileDir}) and remove agy-acp models?\n\nYour main terminal \`agy\` CLI account will NOT be affected.`,
      { signal: ctx.signal, blockedKind: 'question' },
    )
    if (!confirmed) return
  }
  const result = await antigravity.logout()
  if (result.ok) {
    onSignedOut?.()
    const message = 'Disconnected isolated Google Antigravity account and unloaded agy-acp models.'
    ctx.ui.notify(message, 'info')
    showMessage(message)
  } else {
    const message = `Could not disconnect Antigravity: ${result.error ?? 'unknown error'}`
    ctx.ui.notify(message, 'error')
    showMessage(message)
  }
}

export async function runPiKiroLogout(
  kiro: Pick<KiroProvider, 'logout'>,
  ctx: PiExtensionContext,
  showMessage: (text: string) => void,
  onSignedOut?: () => void,
): Promise<void> {
  if (ctx.hasUI) {
    const confirmed = await ctx.ui.confirm(
      'Disconnect Kiro (kiro-cli)',
      'Sign out of `kiro-cli` on this machine and remove kiro-acp models?',
      { signal: ctx.signal, blockedKind: 'question' },
    )
    if (!confirmed) return
  }
  const result = await kiro.logout()
  if (result.ok) {
    onSignedOut?.()
    const message = 'Disconnected Kiro (`kiro-cli logout`) and unloaded kiro-acp models.'
    ctx.ui.notify(message, 'info')
    showMessage(message)
  } else {
    const message = `Could not disconnect Kiro: ${result.error ?? 'unknown error'}`
    ctx.ui.notify(message, 'error')
    showMessage(message)
  }
}

export async function runPiClaudeLogin(
  claude: Pick<ClaudeProvider, 'status' | 'loginStart' | 'resetLogin'>,
  ctx: PiExtensionContext,
  showMessage: (text: string) => void,
  openUrl: (url: string) => Promise<void>,
  options?: ClaudeLoginOptions,
  onSignedIn?: () => Promise<number>,
): Promise<void> {
  const status = await claude.status()
  if (!status.installed) {
    const message = `${status.issue ?? 'Claude Code (`claude`) is not installed.'} Install it from https://code.claude.com/docs/en/setup.`
    ctx.ui.notify(message, 'error')
    showMessage(message)
    return
  }
  if (status.signedIn) {
    const count = (await onSignedIn?.()) ?? status.models?.length ?? 0
    const message = `Using installed claude CLI account (${status.account ?? 'signed in'}) — ${count} models available in /model under claude-acp.`
    ctx.ui.notify(message, 'info')
    showMessage(message)
    return
  }

  ctx.ui.setStatus(STATUS_KEY, 'Claude Code: starting sign-in...')
  try {
    const flow = await claude.loginStart(options)
    if (flow.url) await openUrl(flow.url).catch(() => undefined)
    ctx.ui.notify(flow.instructions, 'info')
    showMessage(flow.instructions)
    ctx.ui.setStatus(STATUS_KEY, 'Claude Code: waiting for browser sign-in...')

    if (ctx.hasUI) {
      const proceed = await ctx.ui.confirm(
        'Claude Code Sign-In',
        `${flow.instructions}\n\nClick Confirm once you have authorized in the browser, or Cancel to abort.`,
        { signal: ctx.signal, blockedKind: 'question' },
      )
      if (!proceed) {
        await claude.resetLogin()
        ctx.ui.notify('Claude Code sign-in cancelled.', 'warning')
        showMessage('Claude Code sign-in was cancelled.')
        return
      }
    }

    const result = await flow.wait
    if (result.ok) {
      const count = (await onSignedIn?.()) ?? 0
      const message = `Signed in to Claude Code. ${count} models are now in /model under claude-acp.`
      ctx.ui.notify(message, 'info')
      showMessage(message)
    } else {
      const message = `Claude Code sign-in failed: ${result.error ?? 'claude did not say why.'} Run /claude-login to try again.`
      ctx.ui.notify(message, 'error')
      showMessage(message)
    }
  } catch (error) {
    await claude.resetLogin()
    const message = `Claude Code sign-in failed: ${(error as Error).message}`
    ctx.ui.notify(message, 'error')
    showMessage(message)
  } finally {
    ctx.ui.setStatus(STATUS_KEY, undefined)
  }
}

export async function runPiClaudeLogout(
  claude: Pick<ClaudeProvider, 'logout'>,
  ctx: PiExtensionContext,
  showMessage: (text: string) => void,
  onSignedOut?: () => void,
): Promise<void> {
  if (ctx.hasUI) {
    const confirmed = await ctx.ui.confirm(
      'Disconnect Claude Code (`claude`)',
      'Sign out of `claude` on this machine and remove claude-acp models?',
      { signal: ctx.signal, blockedKind: 'question' },
    )
    if (!confirmed) return
  }
  const result = await claude.logout()
  if (result.ok) {
    onSignedOut?.()
    const message = 'Disconnected Claude Code (`claude auth logout`) and unloaded claude-acp models.'
    ctx.ui.notify(message, 'info')
    showMessage(message)
  } else {
    const message = `Could not disconnect Claude Code: ${result.error ?? 'unknown error'}`
    ctx.ui.notify(message, 'error')
    showMessage(message)
  }
}

export async function runPiCodexLogin(
  codex: Pick<CodexProvider, 'status' | 'loginStart' | 'resetLogin'>,
  ctx: PiExtensionContext,
  showMessage: (text: string) => void,
  openUrl: (url: string) => Promise<void>,
  options?: CodexLoginOptions,
  onSignedIn?: () => Promise<number>,
): Promise<void> {
  const status = await codex.status()
  if (!status.installed) {
    const message = `${status.issue ?? 'Codex CLI (`codex`) is not installed.'} Install it from https://developers.openai.com/codex/cli.`
    ctx.ui.notify(message, 'error')
    showMessage(message)
    return
  }
  if (status.signedIn) {
    const count = (await onSignedIn?.()) ?? status.models?.length ?? 0
    const message = `Using installed codex CLI (${status.account ?? 'ready'}) — ${count} models available in /model under codex-acp.`
    ctx.ui.notify(message, 'info')
    showMessage(message)
    return
  }

  ctx.ui.setStatus(STATUS_KEY, 'Codex: starting sign-in...')
  try {
    const flow = await codex.loginStart(options)
    if (flow.url) await openUrl(flow.url).catch(() => undefined)
    ctx.ui.notify(flow.instructions, 'info')
    showMessage(flow.instructions)
    ctx.ui.setStatus(STATUS_KEY, flow.userCode ? `Codex: enter code ${flow.userCode}` : 'Codex: waiting for browser sign-in...')

    if (ctx.hasUI) {
      const proceed = await ctx.ui.confirm(
        'Codex CLI Sign-In',
        `${flow.instructions}\n\nClick Confirm once you have authorized in the browser, or Cancel to abort.`,
        { signal: ctx.signal, blockedKind: 'question' },
      )
      if (!proceed) {
        await codex.resetLogin()
        ctx.ui.notify('Codex sign-in cancelled.', 'warning')
        showMessage('Codex sign-in was cancelled.')
        return
      }
    }

    const result = await flow.wait
    if (result.ok) {
      const count = (await onSignedIn?.()) ?? 0
      const message = `Signed in to Codex. ${count} models are now in /model under codex-acp.`
      ctx.ui.notify(message, 'info')
      showMessage(message)
    } else {
      const message = `Codex sign-in failed: ${result.error ?? 'codex did not say why.'} Run /codex-login to try again.`
      ctx.ui.notify(message, 'error')
      showMessage(message)
    }
  } catch (error) {
    await codex.resetLogin()
    const message = `Codex sign-in failed: ${(error as Error).message}`
    ctx.ui.notify(message, 'error')
    showMessage(message)
  } finally {
    ctx.ui.setStatus(STATUS_KEY, undefined)
  }
}

export async function runPiCodexLogout(
  codex: Pick<CodexProvider, 'logout'>,
  ctx: PiExtensionContext,
  showMessage: (text: string) => void,
  onSignedOut?: () => void,
): Promise<void> {
  if (ctx.hasUI) {
    const confirmed = await ctx.ui.confirm(
      'Disconnect Codex (`codex`)',
      'Sign out of `codex` on this machine and remove codex-acp models?',
      { signal: ctx.signal, blockedKind: 'question' },
    )
    if (!confirmed) return
  }
  const result = await codex.logout()
  if (result.ok) {
    onSignedOut?.()
    const message = 'Disconnected Codex (`codex logout`) and unloaded codex-acp models.'
    ctx.ui.notify(message, 'info')
    showMessage(message)
  } else {
    const message = `Could not disconnect Codex: ${result.error ?? 'unknown error'}`
    ctx.ui.notify(message, 'error')
    showMessage(message)
  }
}

export interface PiControlPanelActions {
  getSummary: () => Promise<{
    agyLine: string
    kiroLine: string
    claudeLine: string
    codexLine: string
    agySignedIn: boolean
    kiroSignedIn: boolean
    claudeSignedIn: boolean
    codexSignedIn: boolean
    permissionMode: PermissionMode
    kiroAgent: string
    kiroAgents: readonly string[]
    activeSessions: number
  }>
  agyLogin: () => Promise<void>
  agyLogout: () => Promise<void>
  kiroLogin: () => Promise<void>
  kiroLogout: () => Promise<void>
  claudeLogin: () => Promise<void>
  claudeLogout: () => Promise<void>
  codexLogin: () => Promise<void>
  codexLogout: () => Promise<void>
  refresh: () => Promise<void>
  setMode: (mode: PermissionMode) => Promise<void>
  setKiroAgent: (agent: string) => Promise<void>
  closeSessions: () => Promise<void>
}

export async function openPiControlPanel(
  ctx: PiExtensionContext,
  showMessage: (text: string) => void,
  actions: PiControlPanelActions,
): Promise<void> {
  const summary = await actions.getSummary()
  const statusText = [
    `Antigravity (agy-acp): ${summary.agyLine}`,
    `Kiro (kiro-acp): ${summary.kiroLine}`,
    `Claude Code (claude-acp): ${summary.claudeLine}`,
    `Codex (codex-acp): ${summary.codexLine}`,
    `Permission mode: ${summary.permissionMode} · Kiro agent: ${summary.kiroAgent} · Warm sessions: ${summary.activeSessions}`,
  ].join('\n')

  if (!ctx.hasUI) {
    showMessage(statusText)
    return
  }

  const items: { label: string; run: () => Promise<void> }[] = [
    { label: `Antigravity: Sign in (isolated profile) — ${summary.agyLine}`, run: () => actions.agyLogin() },
    ...(summary.agySignedIn
      ? [{ label: 'Antigravity: Disconnect isolated account', run: () => actions.agyLogout() }]
      : []),
    { label: `Kiro: Check / Sign in (kiro-cli) — ${summary.kiroLine}`, run: () => actions.kiroLogin() },
    ...(summary.kiroSignedIn
      ? [{ label: 'Kiro: Disconnect account (kiro-cli logout)', run: () => actions.kiroLogout() }]
      : []),
    { label: `Claude Code: Check / Sign in (claude) — ${summary.claudeLine}`, run: () => actions.claudeLogin() },
    ...(summary.claudeSignedIn
      ? [{ label: 'Claude Code: Disconnect account (claude auth logout)', run: () => actions.claudeLogout() }]
      : []),
    { label: `Codex: Check / Sign in (codex) — ${summary.codexLine}`, run: () => actions.codexLogin() },
    ...(summary.codexSignedIn
      ? [{ label: 'Codex: Disconnect account (codex logout)', run: () => actions.codexLogout() }]
      : []),
    { label: 'Refresh agy-acp, kiro-acp, claude-acp & codex-acp models in /model', run: () => actions.refresh() },
    {
      label: `Change permission mode (current: ${summary.permissionMode})`,
      run: async () => {
        const next = await ctx.ui.select('Select Permission Mode', [...PERMISSION_MODES], {
          signal: ctx.signal,
          blockedKind: 'question',
        })
        if (next && (PERMISSION_MODES as readonly string[]).includes(next)) {
          await actions.setMode(next as PermissionMode)
        }
      },
    },
    {
      label: `Select Kiro agent (current: ${summary.kiroAgent})`,
      run: async () => {
        const agents = summary.kiroAgents.length > 0 ? [...summary.kiroAgents] : ['default']
        const next = await ctx.ui.select('Select Kiro Agent', agents, {
          signal: ctx.signal,
          blockedKind: 'question',
        })
        if (next) await actions.setKiroAgent(next === 'default' ? '' : next)
      },
    },
    { label: `Close warm sessions (${summary.activeSessions} active)`, run: () => actions.closeSessions() },
  ]

  const picked = await ctx.ui.select(
    'Agent Bridge — Antigravity, Kiro, Claude Code & Codex',
    items.map((item) => item.label),
    {
      signal: ctx.signal,
      blockedKind: 'question',
    },
  )
  if (!picked) return
  const match = items.find((item) => item.label === picked)
  if (match) await match.run()
}
