import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { readLines, seconds, startAgent, type Agent, type RpcMessage } from './acp.ts'

/** What `agy` calls the folder it keeps ACP data in, below its Gemini folder. T3 Code passes the same name. */
const APP_DATA = 'antigravity-acp'

/** Settings that would point agy at an API key, another cloud project or its default storage. T3 Code removes the same ones. */
const REMOVED = new Set([
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_CLOUD_PROJECT',
  'GOOGLE_CLOUD_LOCATION',
  'GOOGLE_CLOUD_QUOTA_PROJECT',
  'GOOGLE_GENAI_USE_VERTEXAI',
  'GCLOUD_PROJECT',
  'CLOUDSDK_CORE_PROJECT',
  'AGY_ACP_CCPA_PROJECT',
  'AGY_ACP_ENABLE_OAUTH',
  'GEMINI_HOME',
  'AGY_ACP_FORCE_FILE_STORAGE',
  'AGY_CLI_DISABLE_AUTO_UPDATE',
  'PYTHONUNBUFFERED',
])

/** How long to wait for agy, in ms. A sign-in waits for a person. */
const WAITS = { reply: 30_000, link: 30_000, signIn: 300_000 }

const NO_SIGN_IN = 'No sign-in is waiting. Call agy_login_start, then send the code it leads to.'
const TIMED_OUT = Symbol('timed out')

interface NewSession {
  sessionId?: string
}

interface SignIn {
  child: ChildProcessWithoutNullStreams
  lines: string[]
  exit: Promise<number | null>
}

export interface AntigravityStatus {
  installed: boolean
  version?: string
  signedIn: boolean
  /** Why the answer is incomplete, in plain words. */
  issue?: string
  profileDir: string
}

export interface Antigravity {
  status(): Promise<AntigravityStatus>
  /** Runs agy's own sign-in and resolves with the Google link the user has to open. */
  loginStart(): Promise<{ url: string }>
  /** Gives agy the code from that page. A code works once. */
  loginSubmit(code: string): Promise<{ ok: boolean; error?: string }>
  /** Ends a waiting sign-in, if there is one. */
  reset(): void
}

export interface AntigravityOptions {
  /** The `agy` program, and anything that must come before its arguments. Default: `agy` from PATH. */
  command?: string | readonly string[]
  /** Folder for this plugin's own Antigravity sign-in and history. */
  profileDir: string
  env?: NodeJS.ProcessEnv
  /** What agy is told about the client it talks to. */
  clientInfo: { name: string; version: string }
  /** Shorter waits, for tests. */
  waits?: Partial<typeof WAITS>
}

/** Arguments that keep this plugin's Antigravity data out of the folders your terminal's `agy` uses. */
export function agyArgs(profileDir: string): string[] {
  return ['acp', '--gemini-dir', profileDir, '--app-data-dir', APP_DATA]
}

export function agyEnvironment(profileDir: string, base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(base)) {
    // Windows treats environment names as case-insensitive, so the comparison is too.
    if (!REMOVED.has(key.toUpperCase())) env[key] = value
  }
  return {
    ...env,
    // Left alone, agy keeps every Google sign-in in one OS keyring entry, so every profile would share one account.
    // It stores the sign-in inside the profile instead once it believes it runs over SSH, as T3 Code makes it.
    SSH_CONNECTION: env.SSH_CONNECTION || '127.0.0.1 0 127.0.0.1 0',
    GEMINI_HOME: profileDir,
    AGY_ACP_FORCE_FILE_STORAGE: '1',
    AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
    PYTHONUNBUFFERED: '1',
  }
}

/** Where this plugin keeps its Antigravity sign-in and history. */
export function defaultProfileDir(env: NodeJS.ProcessEnv = process.env): string {
  // Claude Code's config folder; it honours CLAUDE_CONFIG_DIR too.
  const claudeDir = env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')
  return join(claudeDir, 'claude-mods-agent-bridge', 'antigravity')
}

export function createAntigravity(options: AntigravityOptions): Antigravity {
  const waits = { ...WAITS, ...options.waits }
  const [program = 'agy', ...prefix] = typeof options.command === 'string' ? [options.command] : (options.command ?? [])
  let signIn: SignIn | undefined

  const prepare = () => {
    mkdirSync(options.profileDir, { recursive: true })
    return { cwd: options.profileDir, env: agyEnvironment(options.profileDir, options.env ?? process.env) }
  }
  const missing = () =>
    new Error(`\`${program}\` is not on PATH. Install the Antigravity CLI, then try again.`)
  const explain = (error: NonNullable<RpcMessage['error']>) => `agy answered "${error.message}" (code ${error.code}).`

  const reset = () => {
    const current = signIn
    signIn = undefined
    current?.child.kill()
  }

  return {
    reset,

    async status() {
      const base = { installed: true, signedIn: false, profileDir: options.profileDir }
      const run = prepare()
      let agent: Agent
      try {
        agent = await startAgent(program, [...prefix, ...agyArgs(options.profileDir)], run)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        return { ...base, installed: false, issue: missing().message }
      }
      try {
        const initialized = await agent.request(
          'initialize',
          {
            protocolVersion: 1,
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
            clientInfo: options.clientInfo,
          },
          waits.reply,
        )
        if (initialized.error) return { ...base, issue: explain(initialized.error) }
        const version = (initialized.result as { agentInfo?: { version?: string } } | undefined)?.agentInfo?.version

        // An empty session is the only request agy has that answers "Authentication required" when signed out.
        // It is opened in the profile folder so nothing is written to the project being worked on.
        // No prompt is sent, so no model request is made.
        const created = await agent.request('session/new', { cwd: run.cwd, mcpServers: [] }, waits.reply)
        if (created.error?.code === -32000) return { ...base, version }
        if (created.error) return { ...base, version, issue: explain(created.error) }
        const session = created.result as NewSession | undefined
        if (typeof session?.sessionId === 'string') {
          await agent.request('session/close', { sessionId: session.sessionId }, waits.reply)
        }
        return { installed: true, version, signedIn: true, profileDir: options.profileDir }
      } catch (error) {
        return { ...base, issue: (error as Error).message }
      } finally {
        await agent.close()
      }
    },

    async loginStart() {
      reset()
      const child = spawn(program, [...prefix, ...agyArgs(options.profileDir), '--login'], {
        ...prepare(),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
      // A failed write must not throw from an unheard 'error' event.
      child.stdin.on('error', () => undefined)
      await new Promise<void>((resolve, reject) => {
        child.once('spawn', resolve)
        child.once('error', (error: NodeJS.ErrnoException) => {
          reject(error.code === 'ENOENT' ? missing() : new Error(`${program} could not be started: ${error.message}`))
        })
      })

      const current: SignIn = {
        child,
        lines: [],
        exit: new Promise((resolve) => child.once('exit', (code) => resolve(code))),
      }
      signIn = current
      const url = await new Promise<string>((resolve, reject) => {
        const onExit = (code: number | null) =>
          finish({
            error: new Error(`agy exited with code ${code} before printing a sign-in link. ${current.lines.at(-1) ?? ''}`.trim()),
          })
        const onError = (error: Error) => finish({ error: new Error(`${program} could not be started: ${error.message}`) })
        const finish = (outcome: { url?: string; error?: Error }) => {
          clearTimeout(timer)
          child.off('exit', onExit)
          child.off('error', onError)
          if (outcome.url) {
            resolve(outcome.url)
            return
          }
          // Only drop this sign-in: a newer one may already be waiting.
          if (signIn === current) signIn = undefined
          current.child.kill()
          reject(outcome.error ?? missing())
        }
        const timer = setTimeout(
          () => finish({ error: new Error(`agy printed no sign-in link within ${seconds(waits.link)}.`) }),
          waits.link,
        )
        const onLine = (line: string) => {
          current.lines.push(line)
          const link = /https:\/\/accounts\.google\.com\/\S*/.exec(line)?.[0]
          if (link) finish({ url: link })
        }
        readLines(child.stdout, onLine)
        readLines(child.stderr, onLine)
        child.once('error', onError)
        child.once('exit', onExit)
      })
      return { url }
    },

    async loginSubmit(code: string) {
      if (code.trim() === '') return { ok: false, error: 'No authorization code was given.' }
      const current = signIn
      signIn = undefined
      if (!current || current.child.exitCode !== null) return { ok: false, error: NO_SIGN_IN }

      // agy takes the code, or the full address of the page it leads to, as one line.
      current.child.stdin.write(`${code.replace(/[\r\n]+/g, ' ').trim()}\n`)
      let timer: NodeJS.Timeout | undefined
      const expired = new Promise<typeof TIMED_OUT>((resolve) => {
        timer = setTimeout(() => resolve(TIMED_OUT), waits.signIn)
      })
      const outcome = await Promise.race([current.exit, expired])
      clearTimeout(timer)
      if (outcome === TIMED_OUT) {
        current.child.kill()
        return { ok: false, error: `agy did not finish the sign-in within ${Math.round(waits.signIn / 60_000)} minutes.` }
      }
      if (outcome === 0) return { ok: true }
      const reason = current.lines.at(-1)
      return { ok: false, error: reason ? `agy: ${reason}` : `agy exited with code ${String(outcome)} without saying why.` }
    },
  }
}
