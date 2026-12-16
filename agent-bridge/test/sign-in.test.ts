import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { createAntigravityProvider } from '../core/providers/antigravity.ts'
import { createKiroProvider } from '../core/providers/kiro.ts'
import { createKiroSignIn, createSignIn, type SignInHost, type SignInWaits } from '../opencode/sign-in.ts'

const FAKE_AGY = [process.execPath, join(import.meta.dirname, 'fixtures', 'fake-agy.mjs')] as const
const FAKE_KIRO = [process.execPath, join(import.meta.dirname, 'fixtures', 'fake-kiro.mjs')] as const
const WAITS: SignInWaits = { formMs: 250, pollMs: 5 }

type Answer = 'pending' | { code: string } | { cancelled: true }

/** A sign-in wired to the fake agy, and a host that answers the form from a script. */
function setupAgy(context: TestContext, answers: Answer[], command: string | readonly string[] = FAKE_AGY) {
  const profileDir = mkdtempSync(join(tmpdir(), 'agent-bridge-signin-'))
  const shown: string[] = []
  const cancelled: string[] = []
  const opened: string[] = []
  let asked = 0
  let polls = 0

  const antigravity = createAntigravityProvider({
    command,
    profileDir,
    env: { ...process.env, FAKE_AGY_LOG: join(profileDir, 'launches.jsonl') },
    clientInfo: { name: 'test', version: '0' },
    waits: { reply: 5_000, link: 5_000, signIn: 5_000 },
  })
  context.after(async () => {
    await antigravity.closeAll()
    rmSync(profileDir, { recursive: true, force: true })
  })

  const host: SignInHost = {
    show: async (text) => {
      shown.push(text)
    },
    ask: async () => {
      asked += 1
      return 'form-1'
    },
    state: async () => {
      const next = answers[Math.min(polls, answers.length - 1)] ?? 'pending'
      polls += 1
      return next
    },
    cancel: async (_formID, message) => {
      cancelled.push(message)
    },
    open: async (url) => {
      opened.push(url)
    },
  }

  return { signIn: createSignIn(antigravity, host, WAITS), antigravity, shown, cancelled, opened, asked: () => asked }
}

test('signs in with the code from the form, without asking the model', async (context) => {
  const { signIn, antigravity, shown, opened, asked } = setupAgy(context, ['pending', { code: 'fake-auth-code' }])

  await signIn.start()

  assert.deepEqual(opened, ['https://accounts.google.com/o/oauth2/auth?state=fake'])
  assert.equal(asked(), 1)
  assert.deepEqual(shown, ['You are signed in to Google Antigravity (isolated profile).'])
  assert.equal((await antigravity.status()).signedIn, true)
})

test('only says so when already signed in', async (context) => {
  const { signIn, shown, asked } = setupAgy(context, [{ code: 'fake-auth-code' }])
  await signIn.start()
  shown.length = 0

  await signIn.start()

  assert.equal(asked(), 1)
  assert.equal(shown.length, 1)
  assert.match(shown[0] ?? '', /already signed in to Google Antigravity/)
})

test('reports a code agy refuses', async (context) => {
  const { signIn, shown } = setupAgy(context, [{ code: 'wrong-code' }])

  await signIn.start()

  assert.equal(shown.length, 1)
  assert.match(shown[0] ?? '', /did not finish: agy: couldn't log in: token exchange failed/)
})

test('ends the waiting sign-in when the form is cancelled', async (context) => {
  const { signIn, antigravity, shown } = setupAgy(context, ['pending', { cancelled: true }])

  await signIn.start()

  assert.deepEqual(shown, ['The Google Antigravity sign-in was cancelled.'])
  // The code can no longer be used, because agy is no longer waiting for it.
  assert.match((await antigravity.loginSubmit('fake-auth-code')).error ?? '', /No Antigravity sign-in is waiting/)
})

test('closes the form and says so when no code comes', async (context) => {
  const { signIn, shown, cancelled } = setupAgy(context, ['pending'])

  await signIn.start()

  assert.deepEqual(cancelled, ['The sign-in timed out.'])
  assert.equal(shown.length, 1)
  assert.match(shown[0] ?? '', /timed out\. Run \/agy-login to try again\./)
})

test('says how to install agy when it is missing', async (context) => {
  const { signIn, shown, asked } = setupAgy(context, [], 'agent-bridge-no-such-agy')

  await signIn.start()

  assert.equal(asked(), 0)
  assert.equal(shown.length, 1)
  assert.match(shown[0] ?? '', /not on PATH.*https:\/\/antigravity\.google\/docs\/install/)
})

test('does not start a second sign-in while one waits', async (context) => {
  const { signIn, shown } = setupAgy(
    context,
    ['pending', 'pending', 'pending', 'pending', 'pending', 'pending', { code: 'fake-auth-code' }],
    FAKE_AGY,
  )

  const first = signIn.start()
  await new Promise((resolve) => setTimeout(resolve, 20))
  await signIn.start()
  await first

  assert.equal(shown.at(-1), 'You are signed in to Google Antigravity (isolated profile).')
  assert.equal(shown.filter((text) => /already waiting/.test(text)).length, 1)
})

test('signs in to Kiro via device flow without invoking a model', async (context) => {
  const stateDir = mkdtempSync(join(tmpdir(), 'agent-bridge-kiro-signin-'))
  const kiro = createKiroProvider({
    command: FAKE_KIRO,
    env: { ...process.env, FAKE_KIRO_STATE_DIR: stateDir },
    waits: { probe: 5_000, reply: 5_000, loginStart: 5_000, loginFinish: 5_000 },
  })
  context.after(async () => {
    await kiro.closeAll()
    rmSync(stateDir, { recursive: true, force: true })
  })

  const shown: string[] = []
  const opened: string[] = []
  const flow = createKiroSignIn(kiro, {
    show: async (text) => {
      shown.push(text)
    },
    open: async (url) => {
      opened.push(url)
    },
  })

  await flow.start()

  assert.deepEqual(opened, ['https://view.awsapps.com/start/#/device'])
  assert.match(shown[0] ?? '', /ABCD-EFGH/)
  assert.equal(shown.at(-1), 'You are signed in to Kiro.')
  assert.equal((await kiro.status()).signedIn, true)
})
