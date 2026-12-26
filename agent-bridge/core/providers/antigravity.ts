import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { formatSeconds, readLines, startAcpClient, terminateChild, type AcpClient, type JsonRpcError } from '../acp-client.ts'
import { antigravityProfileDir } from '../profile.ts'
import {
  createSessionPool,
  extractConfigOptions,
  setSessionConfigOption,
  type ManagedSession,
} from '../session-runner.ts'
import {
  flattenSelectOptions,
  type AcpConfigOption,
  type ModelOption,
  type ProviderStatus,
  type SessionSummary,
  type TurnRequest,
  type TurnResult,
} from '../types.ts'

/** Subdirectory under `GEMINI_HOME` where `agy acp` stores profile data. Matches T3 Code. */
const APP_DATA_DIR = 'antigravity-acp'

/**
 * Env vars stripped so the isolated Antigravity CLI profile never picks up an API key,
 * another GCP project, a host browser command, or default keyring behavior. Matches T3 Code's
 * `antigravityAuthSupport.ts`.
 */
const REMOVED_ENV_KEYS = new Set([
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
  'BROWSER',
  'PYTHONUNBUFFERED',
  'ELECTRON_RUN_AS_NODE',
  'CHROME_CRASHPAD_PIPE_NAME',
])

const NO_BROWSER_ERROR_PREFIX = 'No browser is available here'
const NO_SIGN_IN = 'No Antigravity sign-in is waiting. Start `/agy-login` first, then submit the authorization code.'
const TIMED_OUT = Symbol('timed out')

const DEFAULT_WAITS = {
  reply: 30_000,
  link: 30_000,
  signIn: 300_000,
  prompt: 1_800_000,
  idle: 60 * 60_000,
}

interface PendingSignIn {
  child: ChildProcessWithoutNullStreams
  lines: string[]
  exit: Promise<number | null>
}

export interface AntigravityProviderOptions {
  /** Override the `agy` binary (or `[node, script]` in tests). Default: `agy` from PATH. */
  command?: string | readonly string[]
  /** Isolated profile folder. Default: `~/.agent-bridge/antigravity` (or `$AGENT_BRIDGE_HOME/antigravity`). */
  profileDir?: string
  env?: NodeJS.ProcessEnv
  clientInfo?: { name: string; version: string }
  waits?: Partial<typeof DEFAULT_WAITS>
}

export interface AntigravityProvider {
  readonly id: 'antigravity'
  readonly profileDir: string
  status(): Promise<ProviderStatus>
  loginStart(): Promise<{ url: string }>
  loginSubmit(code: string): Promise<{ ok: boolean; error?: string }>
  logout(): Promise<{ ok: boolean; error?: string }>
  resetLogin(): Promise<void>
  runTurn(request: TurnRequest): Promise<TurnResult>
  listSessions(): SessionSummary[]
  closeSession(sessionId: string): Promise<boolean>
  closeAll(): Promise<void>
  drainAll(): Promise<void>
}

/** Token files inside the isolated Antigravity ACP folder (never touches the user's main `agy` keyring/profile). */
export function antigravityTokenPaths(profileDir: string): string[] {
  const dir = join(profileDir, APP_DATA_DIR)
  return [
    join(dir, 'antigravity-oauth-token'),
    join(dir, 'acp_token.json'),
    join(dir, 'oauth_creds.json'),
    join(dir, 'token.json'),
  ]
}

/** CLI arguments isolating Antigravity ACP data from the user's main terminal `agy` profile. */
export function buildAntigravityArgs(profileDir: string): string[] {
  return ['acp', '--gemini-dir', profileDir, '--app-data-dir', APP_DATA_DIR]
}

/**
 * Isolated environment matching T3 Code's `antigravityAuthSupport.ts`.
 * `SSH_CONNECTION` forces `agy` to store Google OAuth tokens in the profile folder instead
 * of sharing one OS keyring entry with the user's main `agy` CLI account.
 */
export function buildAntigravityEnv(profileDir: string, base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(base)) {
    // Windows environment variable names are case-insensitive.
    if (!REMOVED_ENV_KEYS.has(key.toUpperCase())) env[key] = value
  }
  return {
    ...env,
    SSH_CONNECTION: env.SSH_CONNECTION || '127.0.0.1 0 127.0.0.1 0',
    GEMINI_HOME: profileDir,
    AGY_ACP_FORCE_FILE_STORAGE: '1',
    AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
    PYTHONUNBUFFERED: '1',
  }
}

function isSignInRequired(error: JsonRpcError | undefined): boolean {
  if (!error) return false
  return (
    error.code === -32000 ||
    (error.code === -32603 && error.message.startsWith(NO_BROWSER_ERROR_PREFIX))
  )
}

function findThinkingOption(configOptions: readonly AcpConfigOption[]): AcpConfigOption | undefined {
  return configOptions.find(
    (option) =>
      option.type === 'select' &&
      (option.category === 'thought_level' || option.id === 'thought_level' || option.id === 'thinking_level'),
  )
}

interface ModelThinkingInfo {
  effortLevels?: readonly string[]
  defaultEffort?: string
}

function readThinkingInfo(configOptions: readonly AcpConfigOption[]): ModelThinkingInfo {
  const thinkingOpt = findThinkingOption(configOptions)
  const effortLevels = flattenSelectOptions(thinkingOpt).map((entry) => entry.value)
  const defaultEffort = typeof thinkingOpt?.currentValue === 'string' ? thinkingOpt.currentValue : undefined
  return {
    ...(effortLevels.length > 0 ? { effortLevels } : {}),
    ...(defaultEffort ? { defaultEffort } : {}),
  }
}

/**
 * Known model specs that `agy acp` does not advertise in `configOptions`
 * (verified against live `agy 1.6.4` `agy models` and `session/new` responses).
 */
const KNOWN_AGY_MODELS: Readonly<
  Record<
    string,
    {
      contextWindow?: number
      maxOutputTokens?: number
      effortLevels?: readonly string[]
      defaultEffort?: string
      supportsVision?: boolean
    }
  >
> = {
  'gemini-4-neon': {
    contextWindow: 1_048_576,
    maxOutputTokens: 65_536,
    effortLevels: ['low', 'medium', 'high', 'xhigh'],
    defaultEffort: 'high',
    supportsVision: true,
  },
  'gemini-4-carbon': {
    contextWindow: 1_048_576,
    maxOutputTokens: 65_536,
    effortLevels: ['low', 'medium', 'high'],
    defaultEffort: 'medium',
    supportsVision: true,
  },
  'gemini-helium': {
    contextWindow: 1_048_576,
    maxOutputTokens: 65_536,
    effortLevels: ['low', 'medium', 'high', 'xhigh'],
    defaultEffort: 'high',
    supportsVision: true,
  },
  'gemini-4-hydrogen': {
    contextWindow: 1_048_576,
    maxOutputTokens: 65_536,
    effortLevels: ['low', 'medium', 'high', 'xhigh'],
    defaultEffort: 'high',
    supportsVision: true,
  },
  'gemini-pro-orchestrator-neon': {
    contextWindow: 1_048_576,
    maxOutputTokens: 65_536,
    supportsVision: true,
  },
  'gemini-pro-orchestrator': {
    contextWindow: 1_048_576,
    maxOutputTokens: 65_536,
    supportsVision: true,
  },
  'claude-opus-5-5': {
    contextWindow: 1_000_000,
    maxOutputTokens: 64_000,
    effortLevels: ['low', 'medium', 'high'],
    defaultEffort: 'high',
    supportsVision: true,
  },
  'claude-sonnet-5-5': {
    contextWindow: 1_000_000,
    maxOutputTokens: 64_000,
    effortLevels: ['low', 'medium', 'high'],
    defaultEffort: 'high',
    supportsVision: true,
  },
}

function extractModels(
  configOptions: readonly AcpConfigOption[],
  perModelThinking?: ReadonlyMap<string, ModelThinkingInfo>,
  supportsImagePrompts = false,
): {
  models: ModelOption[]
  defaultModel?: string
} {
  const modelOpt = configOptions.find((option) => option.id === 'model' && option.type === 'select')
  const fallbackThinking = readThinkingInfo(configOptions)
  const defaultModel = typeof modelOpt?.currentValue === 'string' ? modelOpt.currentValue : undefined

  const models: ModelOption[] = flattenSelectOptions(modelOpt).map((entry) => {
    const spec = KNOWN_AGY_MODELS[entry.value]
    const observed = perModelThinking?.has(entry.value)
      ? perModelThinking.get(entry.value)!
      : entry.value === defaultModel || !perModelThinking
        ? fallbackThinking
        : {}
    const effortLevels =
      observed.effortLevels && observed.effortLevels.length > 0 ? observed.effortLevels : spec?.effortLevels
    const defaultEffort = observed.defaultEffort ?? spec?.defaultEffort
    const hasVision = Boolean(spec?.supportsVision || supportsImagePrompts)
    return {
      id: entry.value,
      name: entry.name || entry.value,
      ...(entry.description ? { description: entry.description } : {}),
      ...(entry.value === defaultModel ? { isDefault: true } : {}),
      ...(effortLevels && effortLevels.length > 0 ? { effortLevels } : {}),
      ...(defaultEffort ? { defaultEffort } : {}),
      ...(spec?.contextWindow ? { contextWindow: spec.contextWindow } : {}),
      ...(spec?.maxOutputTokens ? { maxOutputTokens: spec.maxOutputTokens } : {}),
      ...(hasVision ? { input: ['text', 'image'] as const } : {}),
    }
  })
  return { models, ...(defaultModel ? { defaultModel } : {}) }
}

/**
 * Matches a legacy 1.3 model ID (e.g. `gemini-3.8-flash-high`) to a listed family ID,
 * matching T3 Code's `legacyAntigravityFamily`.
 */
function legacyFamily(listed: readonly string[], model: string): string | undefined {
  return listed
    .filter((family) => model.startsWith(`${family}-`))
    .toSorted((left, right) => right.length - left.length)[0]
}

export function createAntigravityProvider(options: AntigravityProviderOptions = {}): AntigravityProvider {
  const waits = { ...DEFAULT_WAITS, ...options.waits }
  const baseEnv = options.env ?? process.env
  const profileDir = options.profileDir ?? antigravityProfileDir(baseEnv)
  const clientInfo = options.clientInfo ?? { name: 'claude-mods-agent-bridge', version: '0.2.0' }
  const [program = 'agy', ...prefix] =
    typeof options.command === 'string' ? [options.command] : (options.command ?? [])

  let pendingSignIn: PendingSignIn | undefined

  const prepareRun = (cwd: string) => {
    mkdirSync(profileDir, { recursive: true })
    return { cwd, env: buildAntigravityEnv(profileDir, baseEnv) }
  }

  const missingError = () =>
    new Error(`\`${program}\` is not on PATH. Install the Antigravity CLI from https://antigravity.google/docs/install, then try again.`)

  const explainRpc = (error: JsonRpcError) => `agy answered "${error.message}" (code ${error.code}).`

  const resetLogin = async (): Promise<void> => {
    const current = pendingSignIn
    pendingSignIn = undefined
    if (current) await terminateChild(current.child)
  }

  const openAndInitialize = async (input: {
    cwd: string
    onNotification?: (method: string, params: unknown) => void
    onRequest?: (method: string, params: unknown) => Promise<unknown>
  }): Promise<{ client: AcpClient; version?: string; supportsImagePrompts: boolean }> => {
    const run = prepareRun(input.cwd)
    const client = await startAcpClient(program, [...prefix, ...buildAntigravityArgs(profileDir)], {
      ...run,
      onNotification: input.onNotification,
      onRequest: input.onRequest,
    })
    try {
      const initialized = await client.request(
        'initialize',
        {
          protocolVersion: 1,
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
          clientInfo,
        },
        waits.reply,
      )
      if (initialized.error) {
        throw new Error(explainRpc(initialized.error))
      }
      const initResult = initialized.result as
        | { agentInfo?: { version?: string }; agentCapabilities?: { promptCapabilities?: { image?: boolean } } }
        | undefined
      const version = initResult?.agentInfo?.version
      const supportsImagePrompts = initResult?.agentCapabilities?.promptCapabilities?.image === true
      return { client, ...(version ? { version } : {}), supportsImagePrompts }
    } catch (error) {
      await client.close()
      throw error
    }
  }

  const configureSession = async (session: ManagedSession, request: TurnRequest): Promise<void> => {
    const modelOption = session.configOptions.find((option) => option.id === 'model' && option.type === 'select')
    const currentModel = typeof modelOption?.currentValue === 'string' ? modelOption.currentValue : session.model
    const listedModels = flattenSelectOptions(modelOption).map((entry) => entry.value)

    if (request.model && request.model !== currentModel) {
      const target = request.model.trim()
      if (listedModels.length > 0 && !listedModels.includes(target) && !legacyFamily(listedModels, target)) {
        throw new Error(
          `Antigravity model "${target}" is unavailable for this account. Available: ${listedModels.join(', ')}`,
        )
      }
      await setSessionConfigOption(session, 'model', target, waits.reply)
      session.model = target
    } else if (!session.model && currentModel) {
      session.model = currentModel
    }

    const thinkingOption = findThinkingOption(session.configOptions)
    if (request.effort && thinkingOption) {
      const allowed = flattenSelectOptions(thinkingOption).map((entry) => entry.value)
      if (allowed.length > 0 && !allowed.includes(request.effort)) {
        throw new Error(
          `Thinking level "${request.effort}" is not supported by ${session.model ?? 'this model'}. Available: ${allowed.join(', ')}`,
        )
      }
      if (thinkingOption.currentValue !== request.effort) {
        await setSessionConfigOption(session, thinkingOption.id, request.effort, waits.reply)
      }
      session.effort = request.effort
    } else if (!session.effort && typeof thinkingOption?.currentValue === 'string') {
      session.effort = thinkingOption.currentValue
    }

    // Match `agy acp` native session modes (`default`, `accept-edits`, `plan`), ignoring rejection on older builds.
    const desiredMode = request.permissionMode ?? session.permissionMode
    const agyModeId =
      desiredMode === 'read-only'
        ? 'plan'
        : desiredMode === 'full-access' || desiredMode === 'host' || desiredMode === 'auto-edits'
          ? 'accept-edits'
          : 'default'
    await session.client
      .request('session/set_mode', { sessionId: session.nativeSessionId, modeId: agyModeId }, Math.min(5_000, waits.reply))
      .catch(() => undefined)
  }

  const pool = createSessionPool({
    provider: 'antigravity',
    prefix: 'agy',
    promptTimeoutMs: waits.prompt,
    replyTimeoutMs: waits.reply,
    idleTimeoutMs: waits.idle,
    hooks: {
      async openSession({ cwd, onNotification, onRequest }) {
        const { client } = await openAndInitialize({ cwd, onNotification, onRequest })
        try {
          const created = await client.request('session/new', { cwd, mcpServers: [] }, waits.reply)
          if (isSignInRequired(created.error)) {
            throw new Error(
              `Antigravity is not signed in for isolated profile ${profileDir}. Run /agy-login first.`,
            )
          }
          if (created.error) {
            throw new Error(explainRpc(created.error))
          }
          const result = created.result as { sessionId?: string } | undefined
          if (typeof result?.sessionId !== 'string' || !result.sessionId) {
            throw new Error('agy did not return a sessionId from session/new.')
          }
          return {
            client,
            nativeSessionId: result.sessionId,
            configOptions: extractConfigOptions(created.result),
          }
        } catch (error) {
          await client.close()
          throw error
        }
      },
      configureSession,
    },
  })

  return {
    id: 'antigravity',
    profileDir,
    resetLogin,

    async status(): Promise<ProviderStatus> {
      const base: ProviderStatus = {
        provider: 'antigravity',
        installed: true,
        signedIn: false,
        profileDir,
      }
      let client: AcpClient
      let version: string | undefined
      let supportsImagePrompts = false
      try {
        const opened = await openAndInitialize({ cwd: profileDir })
        client = opened.client
        version = opened.version
        supportsImagePrompts = opened.supportsImagePrompts
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          return { ...base, installed: false, issue: missingError().message }
        }
        return { ...base, issue: (error as Error).message }
      }
      try {
        const created = await client.request('session/new', { cwd: profileDir, mcpServers: [] }, waits.reply)
        if (isSignInRequired(created.error)) {
          return { ...base, ...(version ? { version } : {}) }
        }
        if (created.error) {
          return { ...base, ...(version ? { version } : {}), issue: explainRpc(created.error) }
        }
        const sessionId = (created.result as { sessionId?: string } | undefined)?.sessionId
        const configOptions = extractConfigOptions(created.result)
        // Probe each listed model's exact `thought_level` options in the same temporary session
        // (some Antigravity models support low..xhigh, others low..high, and orchestrators have none).
        const perModelThinking = new Map<string, ModelThinkingInfo>()
        const modelOpt = configOptions.find((option) => option.id === 'model' && option.type === 'select')
        const defaultModelId = typeof modelOpt?.currentValue === 'string' ? modelOpt.currentValue : undefined
        if (defaultModelId) {
          perModelThinking.set(defaultModelId, readThinkingInfo(configOptions))
        }
        if (typeof sessionId === 'string') {
          for (const entry of flattenSelectOptions(modelOpt)) {
            if (entry.value === defaultModelId) continue
            try {
              const switched = await client.request(
                'session/set_config_option',
                { sessionId, configId: 'model', value: entry.value },
                Math.min(5_000, waits.reply),
              )
              if (!switched.error) {
                const updatedOptions = extractConfigOptions(switched.result)
                if (updatedOptions.length > 0) {
                  perModelThinking.set(entry.value, readThinkingInfo(updatedOptions))
                }
              }
            } catch {
              // Keep best-effort probe if a single model switch fails.
            }
          }
          await client.request('session/close', { sessionId }, waits.reply).catch(() => undefined)
        }
        const { models, defaultModel } = extractModels(configOptions, perModelThinking, supportsImagePrompts)
        const tierObj = (
          created.result as { _meta?: { antigravity?: { tier?: { name?: unknown; id?: unknown } } } } | undefined
        )?._meta?.antigravity?.tier
        const tierName = typeof tierObj?.name === 'string' && tierObj.name.trim() ? tierObj.name.trim() : undefined
        const tierId = typeof tierObj?.id === 'string' && tierObj.id.trim() ? tierObj.id.trim() : undefined
        const account = tierName
          ? tierId && !tierName.toLowerCase().includes(tierId.toLowerCase())
            ? `${tierName} (${tierId})`
            : tierName
          : undefined
        return {
          provider: 'antigravity',
          installed: true,
          ...(version ? { version } : {}),
          signedIn: true,
          ...(account ? { account } : {}),
          profileDir,
          ...(models.length > 0 ? { models } : {}),
          ...(defaultModel ? { defaultModel } : {}),
        }
      } catch (error) {
        return { ...base, ...(version ? { version } : {}), issue: (error as Error).message }
      } finally {
        await client.close()
      }
    },

    async loginStart(): Promise<{ url: string }> {
      await resetLogin()
      const child = spawn(program, [...prefix, ...buildAntigravityArgs(profileDir), '--login'], {
        ...prepareRun(profileDir),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
      child.stdin.on('error', () => undefined)
      await new Promise<void>((resolve, reject) => {
        child.once('spawn', resolve)
        child.once('error', (error: NodeJS.ErrnoException) => {
          reject(error.code === 'ENOENT' ? missingError() : new Error(`${program} could not be started: ${error.message}`))
        })
      })

      const current: PendingSignIn = {
        child,
        lines: [],
        exit: new Promise((resolve) => child.once('exit', (code) => resolve(code))),
      }
      pendingSignIn = current

      const url = await new Promise<string>((resolve, reject) => {
        const onExit = (code: number | null) =>
          finish({
            error: new Error(
              `agy exited with code ${String(code)} before printing a sign-in link. ${current.lines.at(-1) ?? ''}`.trim(),
            ),
          })
        const onError = (error: Error) =>
          finish({ error: new Error(`${program} could not be started: ${error.message}`) })
        const finish = (outcome: { url?: string; error?: Error }) => {
          clearTimeout(timer)
          child.off('exit', onExit)
          child.off('error', onError)
          if (outcome.url) {
            resolve(outcome.url)
            return
          }
          if (pendingSignIn === current) pendingSignIn = undefined
          void terminateChild(current.child).finally(() => reject(outcome.error ?? missingError()))
        }
        const timer = setTimeout(
          () => finish({ error: new Error(`agy printed no sign-in link within ${formatSeconds(waits.link)}.`) }),
          waits.link,
        )
        timer.unref()
        const onLine = (line: string) => {
          current.lines.push(line)
          const match = /https:\/\/accounts\.google\.com\/\S*/.exec(line)?.[0]
          if (match) finish({ url: match })
        }
        readLines(child.stdout, onLine)
        readLines(child.stderr, onLine)
        child.once('error', onError)
        child.once('exit', onExit)
      })
      return { url }
    },

    async loginSubmit(code: string): Promise<{ ok: boolean; error?: string }> {
      if (code.trim() === '') return { ok: false, error: 'No authorization code was given.' }
      const current = pendingSignIn
      pendingSignIn = undefined
      if (!current || current.child.exitCode !== null) return { ok: false, error: NO_SIGN_IN }

      current.child.stdin.write(`${code.replace(/[\r\n]+/g, ' ').trim()}\n`)
      let timer: NodeJS.Timeout | undefined
      const expired = new Promise<typeof TIMED_OUT>((resolve) => {
        timer = setTimeout(() => resolve(TIMED_OUT), waits.signIn)
        timer.unref()
      })
      const outcome = await Promise.race([current.exit, expired])
      clearTimeout(timer)
      if (outcome === TIMED_OUT) {
        await terminateChild(current.child)
        return { ok: false, error: `agy did not finish the sign-in within ${Math.round(waits.signIn / 60_000)} minutes.` }
      }
      if (outcome === 0) return { ok: true }
      const reason = current.lines.at(-1)
      return {
        ok: false,
        error: reason ? `agy: ${reason}` : `agy exited with code ${String(outcome)} without saying why.`,
      }
    },

    async logout(): Promise<{ ok: boolean; error?: string }> {
      await Promise.all([resetLogin(), pool.closeAll()])
      try {
        for (const tokenPath of antigravityTokenPaths(profileDir)) {
          rmSync(tokenPath, { force: true })
        }
        return { ok: true }
      } catch (error) {
        return { ok: false, error: (error as Error).message }
      }
    },

    runTurn: pool.runTurn,
    listSessions: pool.listSessions,
    closeSession: pool.closeSession,
    async closeAll() {
      await Promise.all([resetLogin(), pool.closeAll()])
    },
    async drainAll() {
      await Promise.all([resetLogin(), pool.drainAll()])
    },
  }
}
