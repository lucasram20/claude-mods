import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { formatSeconds, readLines, startAcpClient, terminateChild, type AcpClient, type JsonRpcError } from '../acp-client.ts'
import {
  createSessionPool,
  extractConfigOptions,
  setSessionConfigOption,
  waitForConfigOptions,
  type ManagedSession,
} from '../session-runner.ts'
import {
  flattenSelectOptions,
  type AcpConfigOption,
  type AgentOption,
  type ModelOption,
  type PermissionMode,
  type ProviderStatus,
  type SessionSummary,
  type TurnRequest,
  type TurnResult,
} from '../types.ts'

/**
 * Matches T3 Code's `packages/provider-kiro/src/server/acpSupport.ts`:
 * V3 engine + `--auth-method=cli` keeps tokens inside Kiro CLI's credential store.
 * Mode, model, effort and autopilot are configured per session via `session/set_config_option`.
 */
const KIRO_ACP_ARGS = ['acp', '--agent-engine=v3', '--auth-method=cli'] as const
const KIRO_AGENT_CONFIG_ID = 'mode'
const KIRO_MODEL_CONFIG_ID = 'model'
const KIRO_EFFORT_CONFIG_ID = 'effortLevel'
const KIRO_AUTOPILOT_CONFIG_ID = 'autopilot'

const CLAUDE_EFFORT = ['low', 'medium', 'high', 'xhigh', 'max'] as const
const CLAUDE_46_EFFORT = ['low', 'medium', 'high', 'max'] as const
const GPT_56_EFFORT = ['none', ...CLAUDE_EFFORT] as const
const GROK_47_EFFORT = ['low', 'medium', 'high', 'xhigh'] as const
const KIMI_K3_EFFORT = ['low', 'high', 'max'] as const

/**
 * Fallback effort tiers and verified vision support per Kiro model ID.
 * `status()` prefers live `_meta.kiro.{ effortLevels, defaultEffortLevel }` from `session/new`
 * whenever `kiro-cli` reports it, falling back to these values for older CLIs or fixtures.
 */
const KNOWN_EFFORT: Readonly<Record<string, { levels: readonly string[]; defaultLevel: string }>> = {
  'claude-fable-5.1': { levels: CLAUDE_EFFORT, defaultLevel: 'high' },
  'claude-opus-5.5': { levels: CLAUDE_EFFORT, defaultLevel: 'medium' },
  'claude-opus-5': { levels: CLAUDE_EFFORT, defaultLevel: 'high' },
  'claude-opus-4.8': { levels: CLAUDE_EFFORT, defaultLevel: 'high' },
  'claude-opus-4.7': { levels: CLAUDE_EFFORT, defaultLevel: 'xhigh' },
  'claude-opus-4.6': { levels: CLAUDE_46_EFFORT, defaultLevel: 'high' },
  'claude-sonnet-5.6': { levels: CLAUDE_EFFORT, defaultLevel: 'medium' },
  'claude-sonnet-5.5': { levels: CLAUDE_EFFORT, defaultLevel: 'high' },
  'claude-sonnet-5': { levels: CLAUDE_EFFORT, defaultLevel: 'high' },
  'claude-sonnet-4.6': { levels: CLAUDE_46_EFFORT, defaultLevel: 'high' },
  'claude-haiku-5.5': { levels: CLAUDE_EFFORT, defaultLevel: 'medium' },
  'gpt-5.6-sol': { levels: GPT_56_EFFORT, defaultLevel: 'high' },
  'gpt-5.6-terra': { levels: GPT_56_EFFORT, defaultLevel: 'high' },
  'gpt-5.6-luna': { levels: GPT_56_EFFORT, defaultLevel: 'high' },
  'grok-4.7': { levels: GROK_47_EFFORT, defaultLevel: 'high' },
  'kimi-k3': { levels: KIMI_K3_EFFORT, defaultLevel: 'max' },
}

/** Models confirmed to accept image inputs through `kiro-cli acp` (`promptCapabilities.image: true`). */
const VISION_MODELS = new Set([
  'claude-fable-5.1',
  'claude-sonnet-5.6',
  'claude-opus-5.5',
  'claude-sonnet-5.5',
  'claude-haiku-5.5',
  'claude-opus-5',
  'claude-sonnet-5',
  'claude-opus-4.8',
  'claude-opus-4.7',
  'claude-opus-4.6',
  'claude-sonnet-4.6',
  'claude-opus-4.5',
  'claude-sonnet-4.5',
  'claude-haiku-4.5',
  'gpt-5.6-sol',
  'gpt-5.6-terra',
  'gpt-5.6-luna',
  'grok-4.7',
  'kimi-k3',
])

interface LiveKiroModelMeta {
  hasEffort?: boolean
  effortLevels?: readonly string[]
  defaultEffort?: string
}

/** Parses `_meta.kiro` effort metadata attached to each model option in Kiro ACP v3 `session/new`. */
export function parseKiroModelMeta(sessionResult: unknown): Map<string, LiveKiroModelMeta> {
  const map = new Map<string, LiveKiroModelMeta>()
  const modelOpt = extractConfigOptions(sessionResult).find(
    (option) => option.id === KIRO_MODEL_CONFIG_ID && option.type === 'select',
  )
  if (!modelOpt || !Array.isArray(modelOpt.options)) return map
  for (const raw of modelOpt.options) {
    const entry = raw as { value?: unknown; _meta?: { kiro?: Record<string, unknown> } }
    if (typeof entry.value !== 'string' || !entry.value.trim()) continue
    const kiroMeta = entry._meta?.kiro
    if (!kiroMeta || typeof kiroMeta !== 'object') continue
    const hasEffort = kiroMeta.hasEffort === true ? true : kiroMeta.hasEffort === false ? false : undefined
    const effortLevels = Array.isArray(kiroMeta.effortLevels)
      ? kiroMeta.effortLevels.filter((level): level is string => typeof level === 'string' && level.trim().length > 0)
      : undefined
    const defaultEffort =
      typeof kiroMeta.defaultEffortLevel === 'string' && kiroMeta.defaultEffortLevel.trim()
        ? kiroMeta.defaultEffortLevel.trim()
        : undefined
    map.set(entry.value.trim(), {
      ...(hasEffort !== undefined ? { hasEffort } : {}),
      ...(effortLevels && effortLevels.length > 0 ? { effortLevels } : {}),
      ...(defaultEffort ? { defaultEffort } : {}),
    })
  }
  return map
}

const DEFAULT_WAITS = {
  probe: 15_000,
  reply: 30_000,
  loginStart: 30_000,
  loginFinish: 300_000,
  prompt: 1_800_000,
  idle: 60 * 60_000,
}

export interface KiroLoginOptions {
  social?: 'google' | 'github'
  license?: 'free' | 'pro'
}

export interface KiroLoginFlow {
  url?: string
  userCode?: string
  instructions: string
  wait: Promise<{ ok: boolean; error?: string }>
}

export interface KiroProviderOptions {
  /** Override the `kiro-cli` binary (or `[node, script]` in tests). Default: `kiro-cli` from PATH. */
  command?: string | readonly string[]
  env?: NodeJS.ProcessEnv
  clientInfo?: { name: string; version: string }
  waits?: Partial<typeof DEFAULT_WAITS>
}

export interface KiroProvider {
  readonly id: 'kiro'
  status(): Promise<ProviderStatus>
  loginStart(options?: KiroLoginOptions): Promise<KiroLoginFlow>
  logout(): Promise<{ ok: boolean; error?: string }>
  resetLogin(): Promise<void>
  runTurn(request: TurnRequest): Promise<TurnResult>
  listSessions(): SessionSummary[]
  closeSession(sessionId: string): Promise<boolean>
  closeAll(): Promise<void>
  drainAll(): Promise<void>
}

interface CliOutput {
  code: number | null
  stdout: string
  stderr: string
}

function runCliCollect(
  program: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<CliOutput> {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    let stdout = ''
    let stderr = ''
    let done = false

    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk
    })

    const timer = setTimeout(() => {
      if (done) return
      done = true
      try {
        child.kill()
      } catch {
        // Ignore already-exited process.
      }
      reject(new Error(`${program} ${args[0] ?? ''} timed out after ${formatSeconds(timeoutMs)}`))
    }, timeoutMs)
    timer.unref()

    child.once('error', (error: NodeJS.ErrnoException) => {
      if (done) return
      done = true
      clearTimeout(timer)
      reject(error)
    })
    child.once('exit', (code) => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve({ code, stdout, stderr })
    })
  })
}

function parseVersion(output: string): string | undefined {
  const match = /\b(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/.exec(output)
  return match?.[1]
}

/**
 * Parses `kiro-cli whoami --format json`. Matches T3 Code's `kiroAuthFromWhoami`:
 * only decodes the first line because Identity Center logins append a plain-text `Profile:` block.
 */
export function parseKiroWhoami(
  output: CliOutput,
  env: NodeJS.ProcessEnv,
): { signedIn: boolean; account?: string; unknown?: boolean } {
  if (output.code !== 0) {
    if (output.stdout.includes('"account":null') || output.stderr.includes('"account":null')) {
      return { signedIn: false }
    }
    return { signedIn: false, unknown: true }
  }
  const firstLine = output.stdout.trimStart().split(/\r?\n/, 1)[0]?.trim() ?? ''
  let parsed: { accountType?: string | null; email?: string | null; provider?: string | null } | undefined
  try {
    parsed = JSON.parse(firstLine) as typeof parsed
  } catch {
    parsed = undefined
  }
  if (parsed?.accountType === 'ApiKey' || env.KIRO_API_KEY?.trim()) {
    return { signedIn: true, account: 'Kiro API key' }
  }
  const label = parsed?.email?.trim() || parsed?.accountType?.trim() || 'Kiro account'
  return { signedIn: true, account: label }
}

/** Parses `kiro-cli chat --list-models --format json`, preferring live `_meta.kiro` effort data over `KNOWN_EFFORT`. */
export function parseKiroModelList(
  stdout: string,
  liveMeta?: ReadonlyMap<string, LiveKiroModelMeta>,
): { models: ModelOption[]; defaultModel?: string } {
  let parsed:
    | {
        models?: {
          model_id?: string
          model_name?: string
          description?: string
          context_window_tokens?: number
        }[]
        default_model?: string
      }
    | undefined
  try {
    parsed = JSON.parse(stdout.trim()) as typeof parsed
  } catch {
    return { models: [] }
  }
  const defaultModel = typeof parsed?.default_model === 'string' ? parsed.default_model : undefined
  const models: ModelOption[] = []
  for (const entry of parsed?.models ?? []) {
    if (typeof entry.model_id !== 'string' || !entry.model_id.trim()) continue
    const id = entry.model_id.trim()
    const live = liveMeta?.get(id)
    const known = KNOWN_EFFORT[id]
    const effortLevels =
      live?.hasEffort === false
        ? undefined
        : live?.effortLevels && live.effortLevels.length > 0
          ? live.effortLevels
          : known?.levels
    const defaultEffort =
      effortLevels && effortLevels.length > 0
        ? (live?.defaultEffort ?? known?.defaultLevel ?? effortLevels[0])
        : undefined
    const contextWindow =
      typeof entry.context_window_tokens === 'number' && Number.isFinite(entry.context_window_tokens) && entry.context_window_tokens > 0
        ? entry.context_window_tokens
        : undefined
    models.push({
      id,
      name: entry.model_name?.trim() || id,
      ...(entry.description?.trim() ? { description: entry.description.trim() } : {}),
      ...(id === defaultModel ? { isDefault: true } : {}),
      ...(effortLevels && effortLevels.length > 0 ? { effortLevels } : {}),
      ...(defaultEffort ? { defaultEffort } : {}),
      ...(contextWindow ? { contextWindow } : {}),
      ...(VISION_MODELS.has(id) ? { input: ['text', 'image'] as const } : {}),
    })
  }
  return { models, ...(defaultModel ? { defaultModel } : {}) }
}

/** Parses Kiro's `_kiro/config/template` response for available agents (`mode` select option). */
export function parseKiroAgents(template: unknown): { agents: AgentOption[]; defaultAgent?: string } {
  const options = extractConfigOptions(template)
  const mode = options.find((option) => option.id === KIRO_AGENT_CONFIG_ID && option.type === 'select')
  const defaultAgent = typeof mode?.currentValue === 'string' ? mode.currentValue : undefined
  const agents: AgentOption[] = flattenSelectOptions(mode).map((entry) => ({
    id: entry.value.trim(),
    name: entry.name.trim() || entry.value.trim(),
    ...(entry.description?.trim() ? { description: entry.description.trim() } : {}),
    ...(entry.value.trim() === defaultAgent ? { isDefault: true } : {}),
  }))
  return { agents: agents.filter((agent) => agent.id.length > 0), ...(defaultAgent ? { defaultAgent } : {}) }
}

/**
 * Matches T3 Code's `kiroAutopilotValue`: autopilot is `"on"` for `full-access` and `host`
 * (delegated coding-agent permissions) so Kiro never pauses mid-task on `turn_approval` checkpoints;
 * explicit restricted modes (`supervised`, `auto-edits`, `read-only`) keep autopilot `"off"`.
 */
export function kiroAutopilotForMode(mode: PermissionMode): 'on' | 'off' {
  return mode === 'full-access' || mode === 'host' ? 'on' : 'off'
}

export function buildKiroAcpArgs(): string[] {
  return [...KIRO_ACP_ARGS]
}

export function createKiroProvider(options: KiroProviderOptions = {}): KiroProvider {
  const waits = { ...DEFAULT_WAITS, ...options.waits }
  const env = options.env ?? process.env
  const clientInfo = options.clientInfo ?? { name: 'claude-mods-agent-bridge', version: '0.2.0' }
  const [program = 'kiro-cli', ...prefix] =
    typeof options.command === 'string' ? [options.command] : (options.command ?? [])

  let loginChild: ChildProcessWithoutNullStreams | undefined

  const missingError = () =>
    new Error(`\`${program}\` is not on PATH. Install the Kiro CLI from https://kiro.dev/cli, then try again.`)

  const explainRpc = (error: JsonRpcError) => `kiro-cli answered "${error.message}" (code ${error.code}).`

  const resetLogin = async (): Promise<void> => {
    const current = loginChild
    loginChild = undefined
    if (current) await terminateChild(current)
  }

  const openAndInitialize = async (input: {
    cwd: string
    onNotification?: (method: string, params: unknown) => void
    onRequest?: (method: string, params: unknown) => Promise<unknown>
  }): Promise<{ client: AcpClient }> => {
    const client = await startAcpClient(program, [...prefix, ...buildKiroAcpArgs()], {
      cwd: input.cwd,
      env,
      onNotification: input.onNotification,
      onRequest: input.onRequest,
    })
    try {
      const initialized = await client.request(
        'initialize',
        {
          protocolVersion: 1,
          // Opt into Kiro's v2 hooks so Kiro executes user hooks natively instead of forwarding `_kiro/hooks/*` requests.
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
            _meta: { kiro: { hooks: { enabled: true, v2: true } } },
          },
          clientInfo,
        },
        waits.reply,
      )
      if (initialized.error) {
        throw new Error(explainRpc(initialized.error))
      }
      return { client }
    } catch (error) {
      await client.close()
      throw error
    }
  }

  const probeAcpMetadata = async (): Promise<{
    agents: AgentOption[]
    defaultAgent?: string
    modelMeta: Map<string, LiveKiroModelMeta>
  }> => {
    const { client } = await openAndInitialize({ cwd: process.cwd() })
    try {
      const [templateReply, sessionReply] = await Promise.all([
        client.request('_kiro/config/template', {}, waits.probe).catch(() => undefined),
        client.request('session/new', { cwd: process.cwd(), mcpServers: [] }, waits.probe).catch(() => undefined),
      ])
      const agentInfo = templateReply && !templateReply.error ? parseKiroAgents(templateReply.result) : { agents: [] }
      const modelMeta =
        sessionReply && !sessionReply.error ? parseKiroModelMeta(sessionReply.result) : new Map<string, LiveKiroModelMeta>()
      const sid = (sessionReply?.result as { sessionId?: string } | undefined)?.sessionId
      if (typeof sid === 'string' && sid) {
        await client.request('session/close', { sessionId: sid }, Math.min(3_000, waits.probe)).catch(() => undefined)
      }
      return { ...agentInfo, modelMeta }
    } finally {
      await client.close()
    }
  }

  const findOption = (optionsList: readonly AcpConfigOption[], id: string) =>
    optionsList.find((option) => option.id === id)

  const configureSession = async (session: ManagedSession, request: TurnRequest): Promise<void> => {
    // Kiro requires agent (`mode`) BEFORE `model`, because changing the agent resets Kiro's selected model.
    const modeOption = findOption(session.configOptions, KIRO_AGENT_CONFIG_ID)
    const currentAgent = typeof modeOption?.currentValue === 'string' ? modeOption.currentValue : session.agent
    if (request.agent && request.agent !== currentAgent) {
      const listed = flattenSelectOptions(modeOption).map((entry) => entry.value)
      if (listed.length > 0 && !listed.includes(request.agent)) {
        throw new Error(`Kiro agent "${request.agent}" is unavailable. Available: ${listed.join(', ')}`)
      }
      await setSessionConfigOption(session, KIRO_AGENT_CONFIG_ID, request.agent, waits.reply)
      session.agent = request.agent
      // Changing agent may reset model; force re-checking requested model below.
      session.model = undefined
    } else if (!session.agent && currentAgent) {
      session.agent = currentAgent
    }

    const modelOption = findOption(session.configOptions, KIRO_MODEL_CONFIG_ID)
    const currentModel = typeof modelOption?.currentValue === 'string' ? modelOption.currentValue : session.model
    let appliedModel: string | undefined
    if (request.model && request.model !== 'default' && request.model !== currentModel) {
      const listed = flattenSelectOptions(modelOption).map((entry) => entry.value)
      if (listed.length > 0 && !listed.includes(request.model)) {
        throw new Error(`Kiro model "${request.model}" is unavailable. Available: ${listed.join(', ')}`)
      }
      await setSessionConfigOption(session, KIRO_MODEL_CONFIG_ID, request.model, waits.reply)
      session.model = request.model
      appliedModel = request.model
    } else if (!session.model && currentModel) {
      session.model = currentModel
    }

    // Kiro may advertise `effortLevel` slightly after `session/set_config_option(model)` via `config_option_update`.
    if (request.effort) {
      await waitForConfigOptions(
        session,
        (opts) => {
          const opt = findOption(opts, KIRO_EFFORT_CONFIG_ID)
          const currentM = findOption(opts, KIRO_MODEL_CONFIG_ID)
          return Boolean(opt) && (!appliedModel || !currentM || currentM.currentValue === appliedModel)
        },
        Math.min(2_000, waits.reply),
      )
    }

    const effortOption = findOption(session.configOptions, KIRO_EFFORT_CONFIG_ID)
    if (request.effort && effortOption) {
      const allowed = flattenSelectOptions(effortOption).map((entry) => entry.value)
      if (allowed.length === 0 || allowed.includes(request.effort)) {
        if (effortOption.currentValue !== request.effort) {
          // Match T3 Code: keep Kiro's level rather than failing the turn if effort write is rejected mid-switch.
          await setSessionConfigOption(session, KIRO_EFFORT_CONFIG_ID, request.effort, waits.reply)
            .then(() => {
              session.effort = request.effort
            })
            .catch(() => undefined)
        } else {
          session.effort = request.effort
        }
      }
    } else if (!session.effort && typeof effortOption?.currentValue === 'string') {
      session.effort = effortOption.currentValue
    }

    // Kiro V3 sessions start with autopilot="on"; set it explicitly from our permission mode.
    const desiredAutopilot = kiroAutopilotForMode(request.permissionMode ?? session.permissionMode)
    const autopilotOption = findOption(session.configOptions, KIRO_AUTOPILOT_CONFIG_ID)
    if (!autopilotOption || autopilotOption.currentValue !== desiredAutopilot) {
      await setSessionConfigOption(session, KIRO_AUTOPILOT_CONFIG_ID, desiredAutopilot, waits.reply).catch(() => undefined)
    }
  }

  const pool = createSessionPool({
    provider: 'kiro',
    prefix: 'kiro',
    promptTimeoutMs: waits.prompt,
    replyTimeoutMs: waits.reply,
    idleTimeoutMs: waits.idle,
    hooks: {
      async openSession({ cwd, onNotification, onRequest }) {
        const { client } = await openAndInitialize({ cwd, onNotification, onRequest })
        try {
          const created = await client.request('session/new', { cwd, mcpServers: [] }, waits.reply)
          if (created.error) {
            if (created.error.code === -32000) {
              throw new Error('Kiro CLI is not signed in. Run `/kiro-login` or `kiro-cli login` first.')
            }
            throw new Error(explainRpc(created.error))
          }
          const result = created.result as { sessionId?: string } | undefined
          if (typeof result?.sessionId !== 'string' || !result.sessionId) {
            throw new Error('kiro-cli did not return a sessionId from session/new.')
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
    id: 'kiro',
    resetLogin,

    async status(): Promise<ProviderStatus> {
      const base: ProviderStatus = {
        provider: 'kiro',
        installed: true,
        signedIn: false,
      }

      let version: string | undefined
      try {
        const versionOutput = await runCliCollect(program, [...prefix, '--version'], env, waits.probe)
        version = parseVersion(`${versionOutput.stdout} ${versionOutput.stderr}`)
        if (versionOutput.code !== 0) {
          return { ...base, ...(version ? { version } : {}), issue: 'kiro-cli is installed but failed to run `--version`.' }
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          return { ...base, installed: false, issue: missingError().message }
        }
        return { ...base, issue: (error as Error).message }
      }

      let auth: ReturnType<typeof parseKiroWhoami>
      try {
        const whoamiOutput = await runCliCollect(program, [...prefix, 'whoami', '--format', 'json'], env, waits.probe)
        auth = parseKiroWhoami(whoamiOutput, env)
      } catch (error) {
        return { ...base, ...(version ? { version } : {}), issue: (error as Error).message }
      }

      if (!auth.signedIn) {
        return {
          ...base,
          ...(version ? { version } : {}),
          issue: auth.unknown
            ? 'Could not confirm the Kiro sign-in. Run `kiro-cli whoami` or `/kiro-login`.'
            : 'Kiro CLI is installed but not signed in. Run `/kiro-login` or `kiro-cli login`.',
        }
      }

      // Signed-out `--list-models` triggers an interactive browser login, so only probe once `whoami` succeeds.
      const emptyMeta = (): {
        agents: AgentOption[]
        defaultAgent?: string
        modelMeta: Map<string, LiveKiroModelMeta>
      } => ({ agents: [], modelMeta: new Map<string, LiveKiroModelMeta>() })
      const [listOutput, acpMeta] = await Promise.all([
        runCliCollect(program, [...prefix, 'chat', '--list-models', '--format', 'json'], env, waits.probe).catch(
          () => ({ code: 1, stdout: '', stderr: '' }),
        ),
        probeAcpMetadata().catch(emptyMeta),
      ])
      const modelInfo = listOutput.code === 0 ? parseKiroModelList(listOutput.stdout, acpMeta.modelMeta) : { models: [] }

      return {
        provider: 'kiro',
        installed: true,
        ...(version ? { version } : {}),
        signedIn: true,
        ...(auth.account ? { account: auth.account } : {}),
        ...(modelInfo.models.length > 0 ? { models: modelInfo.models } : {}),
        ...(modelInfo.defaultModel ? { defaultModel: modelInfo.defaultModel } : {}),
        ...(acpMeta.agents.length > 0 ? { agents: acpMeta.agents } : {}),
        ...(acpMeta.defaultAgent ? { defaultAgent: acpMeta.defaultAgent } : {}),
      }
    },

    async loginStart(loginOptions: KiroLoginOptions = {}): Promise<KiroLoginFlow> {
      await resetLogin()
      const args = [...prefix, 'login', '--use-device-flow']
      if (loginOptions.social) args.push('--social', loginOptions.social)
      if (loginOptions.license) args.push('--license', loginOptions.license)

      const child = spawn(program, args, { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
      child.stdin.on('error', () => undefined)
      await new Promise<void>((resolve, reject) => {
        child.once('spawn', resolve)
        child.once('error', (error: NodeJS.ErrnoException) => {
          reject(error.code === 'ENOENT' ? missingError() : new Error(`${program} could not be started: ${error.message}`))
        })
      })
      loginChild = child

      const lines: string[] = []
      let foundUrl: string | undefined
      let foundCode: string | undefined
      const exitPromise = new Promise<number | null>((resolve) => {
        child.once('exit', (code) => {
          if (loginChild === child) loginChild = undefined
          resolve(code)
        })
      })

      const parseLine = (line: string) => {
        lines.push(line)
        if (!foundUrl) {
          const urlMatch = /https:\/\/[^\s)]+/.exec(line)?.[0]
          if (urlMatch) foundUrl = urlMatch.replace(/[.,;]+$/, '')
        }
        if (!foundCode) {
          const codeMatch =
            /(?:code|enter)\s*[:=]\s*([A-Z0-9]{4,}(?:-[A-Z0-9]{4,})*)/i.exec(line)?.[1] ??
            /\b([A-Z]{4}-[A-Z]{4})\b/.exec(line)?.[1]
          if (codeMatch) foundCode = codeMatch
        }
      }

      await new Promise<void>((resolve) => {
        let settled = false
        const done = () => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          resolve()
        }
        const timer = setTimeout(done, Math.min(3_000, waits.loginStart))
        timer.unref()
        const onLine = (line: string) => {
          parseLine(line)
          // Once we have the verification link (and either a device code or a short pause), return to show it.
          if (foundUrl && foundCode) done()
        }
        readLines(child.stdout, onLine)
        readLines(child.stderr, onLine)
        child.once('exit', done)
      })

      const wait = (async (): Promise<{ ok: boolean; error?: string }> => {
        let timer: NodeJS.Timeout | undefined
        const expired = new Promise<'timeout'>((resolve) => {
          timer = setTimeout(() => resolve('timeout'), waits.loginFinish)
          timer.unref()
        })
        const outcome = await Promise.race([exitPromise, expired])
        clearTimeout(timer)
        if (outcome === 'timeout') {
          await terminateChild(child)
          return {
            ok: false,
            error: `kiro-cli login did not finish within ${Math.round(waits.loginFinish / 60_000)} minutes.`,
          }
        }
        if (outcome === 0) return { ok: true }
        const reason = lines.at(-1)
        return {
          ok: false,
          error: reason ? `kiro-cli: ${reason}` : `kiro-cli login exited with code ${String(outcome)}.`,
        }
      })()

      const instructions = foundUrl
        ? foundCode
          ? `Open ${foundUrl} and enter code ${foundCode} to finish signing in to Kiro.`
          : `Open ${foundUrl} to finish signing in to Kiro.`
        : lines.length > 0
          ? lines.join('\n')
          : 'Follow the Kiro sign-in prompt in your browser, or run `kiro-cli login` in a terminal.'

      return {
        ...(foundUrl ? { url: foundUrl } : {}),
        ...(foundCode ? { userCode: foundCode } : {}),
        instructions,
        wait,
      }
    },

    async logout(): Promise<{ ok: boolean; error?: string }> {
      await Promise.all([resetLogin(), pool.closeAll()])
      try {
        const result = await runCliCollect(program, [...prefix, 'logout'], env, waits.probe)
        if (result.code === 0) return { ok: true }
        const detail = `${result.stderr} ${result.stdout}`.trim()
        return { ok: false, error: detail || `kiro-cli logout exited with code ${String(result.code)}.` }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          return { ok: false, error: missingError().message }
        }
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
