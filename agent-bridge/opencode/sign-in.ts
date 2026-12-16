import type { AntigravityProvider } from '../core/providers/antigravity.ts'
import type { KiroLoginOptions, KiroProvider } from '../core/providers/kiro.ts'

/** Minimal Antigravity sign-in contract shared with tests and legacy adapters. */
export type SignInAntigravity = Pick<AntigravityProvider, 'status' | 'loginStart' | 'loginSubmit'> & {
  reset?: () => void
  resetLogin?: () => Promise<void>
}

/** What the sign-in flow needs from its host to talk to the user without invoking a model. */
export interface SignInHost {
  /** Shows text in the session. This makes no model request. */
  show(text: string): Promise<void>
  /** Opens a form that asks for the authorization code, and resolves with the form's ID. */
  ask(codeDescription: string): Promise<string>
  /** Current state of a form. */
  state(formID: string): Promise<'pending' | { code: string } | { cancelled: true }>
  /** Closes a form that no longer needs an answer. */
  cancel(formID: string, message: string): Promise<void>
  /** Opens an address in the browser. */
  open(url: string): Promise<void>
}

export interface SignInWaits {
  /** How long the form waits for the code. */
  formMs: number
  /** How often the form is checked. */
  pollMs: number
}

export interface SignIn {
  /** Runs the vendor CLI's own sign-in. Resolves once it finishes, is cancelled, or times out. */
  start(): Promise<void>
}

const WAITS: SignInWaits = { formMs: 600_000, pollMs: 1_000 }
const AGY_INSTALL = 'Install the Antigravity CLI from https://antigravity.google/docs/install so that `agy` is on PATH.'
const AGY_AGAIN = 'Run /agy-login to try again.'
const KIRO_INSTALL = 'Install the Kiro CLI from https://kiro.dev/cli so that `kiro-cli` is on PATH.'
const KIRO_AGAIN = 'Run /kiro-login to try again.'

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function resetPending(antigravity: SignInAntigravity): Promise<void> {
  if (antigravity.resetLogin) {
    await antigravity.resetLogin()
  } else {
    antigravity.reset?.()
  }
}

/**
 * Google's own sign-in for the isolated Antigravity CLI profile, run without a model request:
 * `agy acp --login` prints the Google link, the form asks for the code its page shows,
 * and the code is handed to the waiting `agy`.
 */
export function createSignIn(antigravity: SignInAntigravity, host: SignInHost, waits: SignInWaits = WAITS): SignIn {
  let running = false

  const run = async (): Promise<void> => {
    const status = await antigravity.status()
    if (!status.installed) return host.show(`${status.issue ?? 'Google Antigravity is not installed.'} ${AGY_INSTALL}`)
    if (status.signedIn) {
      const profileNote = status.profileDir ? ` (isolated profile: ${status.profileDir})` : ''
      return host.show(`You are already signed in to Google Antigravity${profileNote}.`)
    }

    let url: string
    try {
      url = (await antigravity.loginStart()).url
    } catch (error) {
      return host.show(`The sign-in could not start: ${(error as Error).message}`)
    }
    await host.open(url).catch(() => undefined)
    const formID = await host.ask(
      `Your browser should have opened Google's sign-in for the isolated agent-bridge profile. If it did not, open this address: ${url} Sign in with Google, then paste the authorization code the page shows.`,
    )

    const deadline = Date.now() + waits.formMs
    for (;;) {
      const state = await host.state(formID)
      if (typeof state !== 'string') {
        if ('code' in state) {
          const result = await antigravity.loginSubmit(state.code)
          await host.show(
            result.ok
              ? 'You are signed in to Google Antigravity (isolated profile).'
              : `The sign-in did not finish: ${result.error ?? 'agy did not say why.'} ${AGY_AGAIN}`,
          )
        } else {
          await resetPending(antigravity)
          await host.show('The Google Antigravity sign-in was cancelled.')
        }
        return
      }
      if (Date.now() >= deadline) {
        await resetPending(antigravity)
        await host.cancel(formID, 'The sign-in timed out.')
        await host.show(`The Google Antigravity sign-in timed out. ${AGY_AGAIN}`)
        return
      }
      await sleep(waits.pollMs)
    }
  }

  return {
    async start() {
      if (running) return host.show('A Google Antigravity sign-in is already waiting for its code.')
      running = true
      try {
        await run()
      } catch (error) {
        await resetPending(antigravity)
        await host.show(`The sign-in could not finish: ${(error as Error).message} ${AGY_AGAIN}`)
      } finally {
        running = false
      }
    },
  }
}

export interface KiroSignInHost {
  show(text: string): Promise<void>
  open(url: string): Promise<void>
}

/**
 * Kiro's own sign-in (`kiro-cli login --use-device-flow`), run without a model request.
 */
export function createKiroSignIn(
  kiro: Pick<KiroProvider, 'status' | 'loginStart' | 'resetLogin'>,
  host: KiroSignInHost,
  options?: KiroLoginOptions,
): SignIn {
  let running = false

  const run = async (): Promise<void> => {
    const status = await kiro.status()
    if (!status.installed) return host.show(`${status.issue ?? 'Kiro CLI is not installed.'} ${KIRO_INSTALL}`)
    if (status.signedIn) {
      return host.show(`You are already signed in to Kiro${status.account ? ` (${status.account})` : ''}.`)
    }

    const flow = await kiro.loginStart(options)
    if (flow.url) await host.open(flow.url).catch(() => undefined)
    await host.show(flow.instructions)

    const result = await flow.wait
    await host.show(
      result.ok
        ? 'You are signed in to Kiro.'
        : `The Kiro sign-in did not finish: ${result.error ?? 'kiro-cli did not say why.'} ${KIRO_AGAIN}`,
    )
  }

  return {
    async start() {
      if (running) return host.show('A Kiro sign-in is already in progress.')
      running = true
      try {
        await run()
      } catch (error) {
        await kiro.resetLogin()
        await host.show(`The Kiro sign-in could not finish: ${(error as Error).message} ${KIRO_AGAIN}`)
      } finally {
        running = false
      }
    },
  }
}
