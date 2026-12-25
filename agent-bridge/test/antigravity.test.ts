import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { createAntigravityProvider, type AntigravityProviderOptions } from '../core/providers/antigravity.ts'

const FAKE_AGY = [process.execPath, join(import.meta.dirname, 'fixtures', 'fake-agy.mjs')] as const
const CLIENT = { name: 'claude-mods-agent-bridge', version: '0.0.0-test' }
const SHORT_WAITS = { reply: 5_000, link: 5_000, signIn: 5_000 }

interface Setup {
  env?: NodeJS.ProcessEnv
  waits?: AntigravityProviderOptions['waits']
}

/** A plugin wired to the fake agy, with its own profile folder that is removed again when the test ends. */
function setup(context: TestContext, { env = {}, waits = SHORT_WAITS }: Setup = {}) {
  const profileDir = mkdtempSync(join(tmpdir(), 'agent-bridge-'))
  const launches = join(profileDir, 'launches.jsonl')
  context.after(async () => {
    await antigravity.closeAll()
    rmSync(profileDir, { recursive: true, force: true })
  })
  const antigravity = createAntigravityProvider({
    command: FAKE_AGY,
    profileDir,
    env: { ...process.env, ...env, FAKE_AGY_LOG: launches },
    clientInfo: CLIENT,
    waits,
  })
  /** How the fake agy was started, oldest launch first. */
  const started = () =>
    readFileSync(launches, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { args: string[]; env: Record<string, string | null> })
  return { antigravity, profileDir, started }
}

test('reports when agy is not installed', async () => {
  const profileDir = mkdtempSync(join(tmpdir(), 'agent-bridge-'))
  const antigravity = createAntigravityProvider({
    command: 'agent-bridge-no-such-agy',
    profileDir,
    env: process.env,
    clientInfo: CLIENT,
    waits: SHORT_WAITS,
  })
  try {
    assert.deepEqual(await antigravity.status(), {
      provider: 'antigravity',
      installed: false,
      signedIn: false,
      issue: '`agent-bridge-no-such-agy` is not on PATH. Install the Antigravity CLI from https://antigravity.google/docs/install, then try again.',
      profileDir,
    })
  } finally {
    await antigravity.closeAll()
    rmSync(profileDir, { recursive: true, force: true })
  }
})

test('starts agy the way T3 Code does, so the profile does not share the terminal sign-in', async (context) => {
  const { antigravity, profileDir, started } = setup(context, { env: { GEMINI_API_KEY: 'must-not-reach-agy' } })

  const status = await antigravity.status()

  assert.equal(status.installed, true)
  assert.equal(status.version, '9.9.9')
  assert.equal(status.signedIn, false)
  const launch = started()[0]
  assert.ok(launch, 'agy was started once')
  assert.deepEqual(launch.args, ['acp', '--gemini-dir', profileDir, '--app-data-dir', 'antigravity-acp'])
  assert.equal(launch.env.GEMINI_HOME, profileDir)
  assert.equal(launch.env.SSH_CONNECTION, '127.0.0.1 0 127.0.0.1 0')
  assert.equal(launch.env.AGY_ACP_FORCE_FILE_STORAGE, '1')
  assert.equal(launch.env.AGY_CLI_DISABLE_AUTO_UPDATE, 'true')
  assert.equal(launch.env.GEMINI_API_KEY, null)
})

test('signs in with the code agy is waiting for', async (context) => {
  const { antigravity, started } = setup(context)
  assert.equal((await antigravity.status()).signedIn, false)

  const { url } = await antigravity.loginStart()
  assert.equal(url, 'https://accounts.google.com/o/oauth2/auth?state=fake')
  assert.deepEqual(await antigravity.loginSubmit('fake-auth-code'), { ok: true })

  const status = await antigravity.status()
  assert.equal(status.signedIn, true)
  assert.deepEqual(started()[1]?.args.slice(-1), ['--login'])
})

test('a rejected code is reported, and cannot be sent twice', async (context) => {
  const { antigravity } = setup(context)
  await antigravity.loginStart()

  const refused = await antigravity.loginSubmit('wrong-code')
  assert.equal(refused.ok, false)
  assert.match(refused.error ?? '', /couldn't log in: token exchange failed/)

  const again = await antigravity.loginSubmit('fake-auth-code')
  assert.equal(again.ok, false)
  assert.match(again.error ?? '', /No Antigravity sign-in is waiting/)
})

test('each login start replaces the sign-in that was waiting', async (context) => {
  const { antigravity } = setup(context)
  await antigravity.loginStart()
  await antigravity.loginStart()

  assert.deepEqual(await antigravity.loginSubmit('fake-auth-code'), { ok: true })
})

test('an empty code is refused without asking agy', async (context) => {
  const { antigravity } = setup(context)
  await antigravity.loginStart()

  const refused = await antigravity.loginSubmit('  ')
  assert.equal(refused.ok, false)
  assert.match(refused.error ?? '', /No authorization code was given/)
  // The sign-in is still there and still works.
  assert.deepEqual(await antigravity.loginSubmit('fake-auth-code'), { ok: true })
})

test('says so when agy never answers', async (context) => {
  const { antigravity } = setup(context, { env: { FAKE_AGY_MODE: 'hang' }, waits: { ...SHORT_WAITS, reply: 300 } })

  const status = await antigravity.status()
  assert.equal(status.signedIn, false)
  assert.match(status.issue ?? '', /initialize got no answer within 0\.3 seconds/)
})

test('says so when agy exits before answering', async (context) => {
  const { antigravity } = setup(context, { env: { FAKE_AGY_MODE: 'crash' } })

  const status = await antigravity.status()
  assert.equal(status.signedIn, false)
  assert.match(status.issue ?? '', /exited with code 1 before answering/)
})
