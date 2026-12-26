import { spawn } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createAgentBridge } from '../../core/bridge.ts'
import type { ModelOption } from '../../core/types.ts'
import {
  buildCodexShimModelEntries,
  hasManagedCodexMcpConfig,
  hasManagedCodexShimModels,
  mergeCodexShimModels,
  patchCodexMcpConfig,
  removeCodexShimModels,
  unpatchCodexMcpConfig,
} from '../../codex/models.ts'
import { DEFAULT_CODEX_BRIDGE_HOST, DEFAULT_CODEX_BRIDGE_PORT } from '../../codex/server.ts'

export type InstallTarget = 'all' | 'opencode' | 'pi' | 'claude' | 'codex'

export const CODEX_SHIM_REPO_URL = 'https://github.com/sybil-solutions/codex-shim'

export interface BinaryCheck {
  installed: boolean
  version?: string
}

export interface HostConfigState {
  configPath: string
  configExists: boolean
  installed: boolean
  registeredPath?: string
  /** Host install strategy (OpenCode: auto-discovered dir vs legacy opencode.json; Claude: skills-dir vs marketplace). */
  installMode?: 'directory' | 'legacy-config' | 'skills-dir' | 'marketplace'
}

export interface VersionStamp {
  version: string
  tag?: string
  installedAt?: string
}

export interface ReleaseCheckResult {
  latestVersion?: string
  latestTag?: string
  error?: string
}

export interface EnvironmentReport {
  platform: NodeJS.Platform
  bridgeHome: string
  runtimeDir: string
  runtimeInstalled: boolean
  installedVersion?: string
  runtimeVersion?: string
  antigravityProfileDir: string
  opencodeBin: BinaryCheck
  piBin: BinaryCheck
  agyBin: BinaryCheck
  kiroBin: BinaryCheck
  claudeBin: BinaryCheck
  codexBin: BinaryCheck
  codexShimBin: BinaryCheck
  opencodeConfig: HostConfigState
  piConfig: HostConfigState
  claudeConfig: HostConfigState
  codexConfig: HostConfigState
  codexBridgeRunning: boolean
}

export interface UpdateCheckOutcome {
  status: 'not-installed' | 'up-to-date' | 'updated'
  previousVersion?: string
  currentVersion: string
  targets: ('opencode' | 'pi' | 'claude' | 'codex')[]
  result?: InstallResult
}

export interface ClaudeInstallReport {
  skipped?: boolean
  reason?: string
  pluginDir?: string
  mode?: 'skills-dir' | 'marketplace'
}

export interface CodexInstallReport {
  skipped?: boolean
  reason?: string
  configPath?: string
  modelsJsonPath?: string
  addedModels?: number
  preservedModels?: number
  shimInstalled?: boolean
  shimGenerated?: boolean
  bridgeStarted?: boolean
  backupPath?: string
}

export interface InstallResult {
  runtimeDir: string
  opencode?: { configPath: string; pluginPath: string; backupPath?: string; reloaded: boolean }
  pi?: { configPath: string; packagePath: string; backupPath?: string }
  claude?: ClaudeInstallReport
  codex?: CodexInstallReport
  warnings: string[]
}

export interface UninstallResult {
  opencode?: { configPath: string; removed: boolean; reloaded: boolean }
  pi?: { configPath: string; removed: boolean }
  claude?: { pluginDir: string; removed: boolean; marketplaceManaged?: boolean }
  codex?: {
    configPath: string
    modelsJsonPath: string
    removedMcp: boolean
    removedModels: number
    bridgeStopped: boolean
  }
  runtimeRemoved: boolean
}

export interface InstallerPaths {
  homeDir: string
  bridgeHome: string
  runtimeDir: string
  antigravityProfileDir: string
  opencodeConfigPath: string
  opencodePluginDir: string
  piSettingsPath: string
  claudeSkillsPluginDir: string
  claudeInstalledPluginsPath: string
  codexConfigPath: string
  codexShimModelsPath: string
  codexBridgePidPath: string
  runtimeSourceDir?: string
}

export function normalizeConfigPath(p: string): string {
  return p.replace(/\\/g, '/')
}

export function resolveInstallerPaths(env: NodeJS.ProcessEnv = process.env, homeOverride?: string): InstallerPaths {
  const home = homeOverride ?? homedir()
  const bridgeHome = env.AGENT_BRIDGE_HOME?.trim()
    ? resolve(env.AGENT_BRIDGE_HOME.trim())
    : join(home, '.agent-bridge')
  const xdgConfig = env.XDG_CONFIG_HOME?.trim()
  const opencodeDir = xdgConfig ? join(resolve(xdgConfig), 'opencode') : join(home, '.config', 'opencode')
  const opencodeConfigPath = join(opencodeDir, 'opencode.json')
  const opencodePluginDir = join(opencodeDir, 'plugins', 'agent-bridge')
  const piDir = env.PI_CODING_AGENT_DIR?.trim()
    ? resolve(env.PI_CODING_AGENT_DIR.trim())
    : join(home, '.pi', 'agent')
  const piSettingsPath = join(piDir, 'settings.json')
  const claudeDir = env.CLAUDE_CONFIG_DIR?.trim() ? resolve(env.CLAUDE_CONFIG_DIR.trim()) : join(home, '.claude')
  const claudeSkillsPluginDir = join(claudeDir, 'skills', 'agent-bridge')
  const claudeInstalledPluginsPath = join(claudeDir, 'plugins', 'installed_plugins.json')
  const codexDir = env.CODEX_HOME?.trim() ? resolve(env.CODEX_HOME.trim()) : join(home, '.codex')
  const codexConfigPath = join(codexDir, 'config.toml')
  const codexShimModelsPath = join(home, '.codex-shim', 'models.json')
  const codexBridgePidPath = join(bridgeHome, 'codex-bridge.pid')
  return {
    homeDir: home,
    bridgeHome,
    runtimeDir: join(bridgeHome, 'runtime'),
    antigravityProfileDir: join(bridgeHome, 'antigravity'),
    opencodeConfigPath,
    opencodePluginDir,
    piSettingsPath,
    claudeSkillsPluginDir,
    claudeInstalledPluginsPath,
    codexConfigPath,
    codexShimModelsPath,
    codexBridgePidPath,
  }
}

/**
 * Finds the source directory containing Agent Bridge's `core/`, `opencode/`, and `pi/` folders.
 * Works both inside a packaged GitHub Release archive (`../runtime`) and inside a git checkout (`../..`).
 */
export function resolveRuntimeSourceDir(fromModuleUrl: string = import.meta.url): string {
  const here = dirname(fileURLToPath(fromModuleUrl))
  const candidates = [
    resolve(here, '..', 'runtime'),
    resolve(here, '..', '..'),
    resolve(here, '..', '..', '..'),
  ]
  for (const dir of candidates) {
    if (
      existsSync(join(dir, 'core', 'bridge.ts')) &&
      existsSync(join(dir, 'opencode', 'package.json')) &&
      existsSync(join(dir, 'pi', 'package.json'))
    ) {
      return dir
    }
  }
  throw new Error(
    'Could not locate Agent Bridge runtime files (core/, opencode/, pi/). Re-run the installer from a release archive or the claude-mods repo.',
  )
}

function runCommandQuick(command: string, args: readonly string[], timeoutMs = 4_000): Promise<{ ok: boolean; output: string }> {
  const execOnce = (program: string, argv: readonly string[]): Promise<{ ok: boolean; output: string; enoent?: boolean }> =>
    new Promise((resolvePromise) => {
      let stdout = ''
      let stderr = ''
      let settled = false
      const finish = (ok: boolean, enoent = false) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolvePromise({ ok, output: `${stdout}\n${stderr}`.trim(), ...(enoent ? { enoent: true } : {}) })
      }
      const child = spawn(program, argv, {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
      child.stdout.setEncoding('utf8')
      child.stderr.setEncoding('utf8')
      child.stdout.on('data', (chunk: string) => {
        stdout += chunk
      })
      child.stderr.on('data', (chunk: string) => {
        stderr += chunk
      })
      const timer = setTimeout(() => {
        try {
          child.kill()
        } catch {
          // Ignore already-exited child.
        }
        finish(false)
      }, timeoutMs)
      timer.unref()
      child.once('error', (error: NodeJS.ErrnoException) => finish(false, error.code === 'ENOENT'))
      child.once('exit', (code) => finish(code === 0))
    })

  return execOnce(command, args).then((first) => {
    if (!first.enoent || process.platform !== 'win32') return { ok: first.ok, output: first.output }
    // On Windows, npm-installed CLIs (`pi`, `opencode`) ship as `.cmd` shims; Node 22+ requires `cmd.exe /c` without `shell: true`.
    return execOnce('cmd.exe', ['/d', '/s', '/c', `${command}.cmd`, ...args]).then((res) => ({
      ok: res.ok,
      output: res.output,
    }))
  })
}

function parseVersionToken(output: string): string | undefined {
  return /\b(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/.exec(output)?.[1]
}

export async function probeBinary(command: string): Promise<BinaryCheck> {
  const res = await runCommandQuick(command, ['--version'])
  if (!res.ok) return { installed: false }
  const version = parseVersionToken(res.output)
  return { installed: true, ...(version ? { version } : {}) }
}

function isAgentBridgePath(entry: string, kind: 'opencode' | 'pi', baseDir: string): boolean {
  const trimmed = entry.trim()
  if (!trimmed || trimmed.startsWith('npm:') || trimmed.startsWith('git:')) return false
  const resolved = isAbsolute(trimmed) ? trimmed : resolve(baseDir, trimmed)
  const norm = normalizeConfigPath(resolved).replace(/\/+$/, '').toLowerCase()
  return (
    norm.endsWith(`/agent-bridge/${kind}`) ||
    norm.endsWith(`/.agent-bridge/runtime/${kind}`) ||
    norm.endsWith(`/agent-bridge/runtime/${kind}`)
  )
}

function readJsonObject(filePath: string): Record<string, unknown> {
  if (!existsSync(filePath)) return {}
  const raw = readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '').trim()
  if (!raw) return {}
  const parsed: unknown = JSON.parse(raw)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Expected a JSON object in ${filePath}`)
  }
  return parsed as Record<string, unknown>
}

function ensureBackup(filePath: string): string | undefined {
  if (!existsSync(filePath)) return undefined
  const backupPath = `${filePath}.bak-pre-agent-bridge`
  if (!existsSync(backupPath)) {
    copyFileSync(filePath, backupPath)
  }
  return backupPath
}

export function inspectHostConfigs(paths: InstallerPaths): {
  opencodeConfig: HostConfigState
  piConfig: HostConfigState
  claudeConfig: HostConfigState
  codexConfig: HostConfigState
} {
  const inspectOpenCode = (): HostConfigState => {
    const pluginManifest = join(paths.opencodePluginDir, 'package.json')
    const configExists = existsSync(paths.opencodeConfigPath)
    if (existsSync(pluginManifest)) {
      return {
        configPath: paths.opencodePluginDir,
        configExists: true,
        installed: true,
        registeredPath: normalizeConfigPath(resolve(paths.opencodePluginDir)),
        installMode: 'directory',
      }
    }
    if (!configExists) {
      return { configPath: paths.opencodePluginDir, configExists: false, installed: false }
    }
    try {
      const data = readJsonObject(paths.opencodeConfigPath)
      const list = Array.isArray(data.plugins) ? data.plugins : []
      const baseDir = dirname(paths.opencodeConfigPath)
      const found = list.find(
        (entry): entry is string => typeof entry === 'string' && isAgentBridgePath(entry, 'opencode', baseDir),
      )
      return {
        configPath: found ? paths.opencodeConfigPath : paths.opencodePluginDir,
        configExists: true,
        installed: Boolean(found),
        ...(found ? { registeredPath: found, installMode: 'legacy-config' as const } : {}),
      }
    } catch {
      return { configPath: paths.opencodePluginDir, configExists: true, installed: false }
    }
  }

  const inspectPi = (): HostConfigState => {
    const configPath = paths.piSettingsPath
    const configExists = existsSync(configPath)
    if (!configExists) return { configPath, configExists: false, installed: false }
    try {
      const data = readJsonObject(configPath)
      const list = Array.isArray(data.packages) ? data.packages : []
      const baseDir = dirname(configPath)
      const found = list.find(
        (entry): entry is string => typeof entry === 'string' && isAgentBridgePath(entry, 'pi', baseDir),
      )
      return {
        configPath,
        configExists: true,
        installed: Boolean(found),
        ...(found ? { registeredPath: found } : {}),
      }
    } catch {
      return { configPath, configExists: true, installed: false }
    }
  }

  const inspectClaude = (): HostConfigState => {
    const skillsManifest = join(paths.claudeSkillsPluginDir, '.claude-plugin', 'plugin.json')
    if (existsSync(skillsManifest)) {
      return {
        configPath: paths.claudeSkillsPluginDir,
        configExists: true,
        installed: true,
        registeredPath: normalizeConfigPath(resolve(paths.claudeSkillsPluginDir)),
        installMode: 'skills-dir',
      }
    }
    if (existsSync(paths.claudeInstalledPluginsPath)) {
      try {
        const parsed = readJsonObject(paths.claudeInstalledPluginsPath)
        const plugins = parsed.plugins as Record<string, unknown> | undefined
        const entry = plugins?.['agent-bridge@agent-bridge']
        if (Array.isArray(entry) && entry.length > 0) {
          const first = entry[0] as { installPath?: unknown } | undefined
          const registeredPath =
            typeof first?.installPath === 'string' && first.installPath.trim()
              ? normalizeConfigPath(first.installPath)
              : normalizeConfigPath(paths.claudeInstalledPluginsPath)
          return {
            configPath: paths.claudeInstalledPluginsPath,
            configExists: true,
            installed: true,
            registeredPath,
            installMode: 'marketplace',
          }
        }
      } catch {
        // Ignore unreadable installed_plugins.json.
      }
    }
    return {
      configPath: paths.claudeSkillsPluginDir,
      configExists: existsSync(paths.claudeInstalledPluginsPath),
      installed: false,
    }
  }

  const inspectCodex = (): HostConfigState => {
    const hasModels = hasManagedCodexShimModels(paths.codexShimModelsPath)
    const hasMcp = hasManagedCodexMcpConfig(paths.codexConfigPath)
    const configExists = existsSync(paths.codexConfigPath) || existsSync(paths.codexShimModelsPath)
    return {
      configPath: paths.codexShimModelsPath,
      configExists,
      installed: hasModels || hasMcp,
      ...(hasModels ? { registeredPath: normalizeConfigPath(resolve(paths.codexShimModelsPath)) } : {}),
    }
  }

  return {
    opencodeConfig: inspectOpenCode(),
    piConfig: inspectPi(),
    claudeConfig: inspectClaude(),
    codexConfig: inspectCodex(),
  }
}

export async function checkCodexBridgeHealth(
  host = DEFAULT_CODEX_BRIDGE_HOST,
  port = DEFAULT_CODEX_BRIDGE_PORT,
  timeoutMs = 800,
): Promise<boolean> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  timer.unref()
  try {
    const res = await fetch(`http://${host}:${port}/health`, {
      headers: { Connection: 'close' },
      signal: controller.signal,
    })
    const ok = res.ok
    await res.body?.cancel().catch(() => undefined)
    return ok
  } catch {
    return false
  } finally {
    clearTimeout(timer)
  }
}

export async function startCodexBridgeDaemon(
  runtimeDir: string,
  pidPath: string,
  host = DEFAULT_CODEX_BRIDGE_HOST,
  port = DEFAULT_CODEX_BRIDGE_PORT,
): Promise<boolean> {
  if (await checkCodexBridgeHealth(host, port)) return true
  const entry = join(runtimeDir, 'codex', 'main.ts')
  if (!existsSync(entry)) return false
  try {
    const child = spawn(
      process.execPath,
      [entry, '--host', host, '--port', String(port), '--pid-file', pidPath],
      {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      },
    )
    child.unref()
  } catch {
    return false
  }
  const deadline = Date.now() + 3_000
  while (Date.now() < deadline) {
    if (await checkCodexBridgeHealth(host, port, 400)) return true
    await new Promise((r) => setTimeout(r, 150))
  }
  return false
}

export function stopCodexBridgeDaemon(pidPath: string): boolean {
  if (!existsSync(pidPath)) return false
  try {
    const pid = Number.parseInt(readFileSync(pidPath, 'utf8').trim(), 10)
    rmSync(pidPath, { force: true })
    if (Number.isInteger(pid) && pid > 0) {
      try {
        process.kill(pid)
        return true
      } catch {
        return false
      }
    }
  } catch {
    // Ignore stale PID file.
  }
  return false
}

async function ensureCodexShimInstalled(): Promise<{ installed: boolean; installedNow: boolean; error?: string }> {
  const probe = await runCommandQuick('codex-shim', ['--help'], 4_000)
  if (probe.ok) return { installed: true, installedNow: false }
  const installAttempts: readonly [string, readonly string[]][] = [
    ['uv', ['tool', 'install', '--from', `git+${CODEX_SHIM_REPO_URL}.git`, 'codex-shim']],
    ['pip', ['install', `git+${CODEX_SHIM_REPO_URL}.git`]],
    ['python', ['-m', 'pip', 'install', `git+${CODEX_SHIM_REPO_URL}.git`]],
    ['python3', ['-m', 'pip', 'install', `git+${CODEX_SHIM_REPO_URL}.git`]],
  ]
  for (const [cmd, args] of installAttempts) {
    const res = await runCommandQuick(cmd, args, 120_000)
    if (res.ok) {
      const verify = await runCommandQuick('codex-shim', ['--help'], 4_000)
      if (verify.ok) return { installed: true, installedNow: true }
    }
  }
  return {
    installed: false,
    installedNow: false,
    error: `Could not auto-install codex-shim. Install Python 3.11+ and run: pip install git+${CODEX_SHIM_REPO_URL}.git`,
  }
}

const RELEASES_API_URL = 'https://api.github.com/repos/lucasram20/claude-mods/releases?per_page=30'
const RELEASE_TAG_PREFIX = 'agent-bridge-v'

/** Compares two semver strings (`a` vs `b`). Returns 1 if a > b, -1 if a < b, 0 if equal. */
export function compareSemver(a: string | undefined, b: string | undefined): number {
  const parse = (value: string | undefined): [number, number, number] => {
    const clean = (value ?? '').replace(/^agent-bridge-v|^v/i, '').split('-')[0] ?? ''
    const parts = clean.split('.').map((n) => Number.parseInt(n, 10))
    return [
      Number.isFinite(parts[0]) ? parts[0]! : 0,
      Number.isFinite(parts[1]) ? parts[1]! : 0,
      Number.isFinite(parts[2]) ? parts[2]! : 0,
    ]
  }
  const left = parse(a)
  const right = parse(b)
  for (let i = 0; i < 3; i += 1) {
    if (left[i]! > right[i]!) return 1
    if (left[i]! < right[i]!) return -1
  }
  return 0
}

export function readVersionStamp(dir: string): VersionStamp | undefined {
  const file = join(dir, 'version.json')
  if (!existsSync(file)) return undefined
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<VersionStamp>
    if (typeof parsed.version === 'string' && parsed.version.trim()) {
      return {
        version: parsed.version.trim(),
        ...(typeof parsed.tag === 'string' ? { tag: parsed.tag } : {}),
        ...(typeof parsed.installedAt === 'string' ? { installedAt: parsed.installedAt } : {}),
      }
    }
  } catch {
    // Ignore corrupt or missing stamp.
  }
  return undefined
}

export function writeVersionStamp(dir: string, version: string, tag?: string): void {
  mkdirSync(dir, { recursive: true })
  const stamp: VersionStamp = {
    version,
    tag: tag ?? `${RELEASE_TAG_PREFIX}${version}`,
    installedAt: new Date().toISOString(),
  }
  writeFileSync(join(dir, 'version.json'), `${JSON.stringify(stamp, null, 2)}\n`, 'utf8')
}

export async function fetchLatestReleaseVersion(timeoutMs = 5_000): Promise<ReleaseCheckResult> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  timer.unref()
  try {
    const res = await fetch(RELEASES_API_URL, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'agent-bridge-installer',
      },
      signal: controller.signal,
    })
    if (!res.ok) return { error: `GitHub API HTTP ${res.status}` }
    const list = (await res.json()) as unknown
    if (!Array.isArray(list)) return {}
    const match = list.find(
      (entry): entry is { tag_name: string; draft?: boolean } =>
        Boolean(entry) &&
        typeof entry === 'object' &&
        (entry as { draft?: unknown }).draft !== true &&
        typeof (entry as { tag_name?: unknown }).tag_name === 'string' &&
        ((entry as { tag_name: string }).tag_name).startsWith(RELEASE_TAG_PREFIX),
    )
    if (!match) return {}
    return {
      latestTag: match.tag_name,
      latestVersion: match.tag_name.slice(RELEASE_TAG_PREFIX.length),
    }
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) }
  } finally {
    clearTimeout(timer)
  }
}

export async function inspectEnvironment(
  paths: InstallerPaths = resolveInstallerPaths(),
): Promise<EnvironmentReport> {
  const [opencodeBin, piBin, agyBin, kiroBin, claudeBin, codexBin, codexShimHelp, codexBridgeRunning] =
    await Promise.all([
      probeBinary('opencode'),
      probeBinary('pi'),
      probeBinary('agy'),
      probeBinary('kiro-cli'),
      probeBinary('claude'),
      probeBinary('codex'),
      runCommandQuick('codex-shim', ['--help'], 3_000),
      checkCodexBridgeHealth(),
    ])
  const codexShimBin: BinaryCheck = { installed: codexShimHelp.ok }
  const { opencodeConfig, piConfig, claudeConfig, codexConfig } = inspectHostConfigs(paths)
  const runtimeInstalled =
    existsSync(join(paths.runtimeDir, 'core', 'bridge.ts')) &&
    existsSync(join(paths.runtimeDir, 'opencode', 'package.json')) &&
    existsSync(join(paths.runtimeDir, 'pi', 'package.json'))
  const installedVersion = readVersionStamp(paths.bridgeHome)?.version
  const runtimeVersion = readVersionStamp(paths.runtimeDir)?.version

  return {
    platform: process.platform,
    bridgeHome: paths.bridgeHome,
    runtimeDir: paths.runtimeDir,
    runtimeInstalled,
    ...(installedVersion ? { installedVersion } : {}),
    ...(runtimeVersion ? { runtimeVersion } : {}),
    antigravityProfileDir: paths.antigravityProfileDir,
    opencodeBin,
    piBin,
    agyBin,
    kiroBin,
    claudeBin,
    codexBin,
    codexShimBin,
    opencodeConfig,
    piConfig,
    claudeConfig,
    codexConfig,
    codexBridgeRunning,
  }
}

/** Recursively syncs `srcDir` into `dstDir` while leaving byte-identical files untouched (prevents watcher churn). */
function syncDirIncrementally(srcDir: string, dstDir: string): void {
  mkdirSync(dstDir, { recursive: true })
  const srcEntries = new Set(readdirSync(srcDir))
  for (const existing of readdirSync(dstDir)) {
    if (!srcEntries.has(existing)) {
      rmSync(join(dstDir, existing), { recursive: true, force: true })
    }
  }
  for (const name of srcEntries) {
    const srcPath = join(srcDir, name)
    const dstPath = join(dstDir, name)
    const st = statSync(srcPath)
    if (st.isDirectory()) {
      syncDirIncrementally(srcPath, dstPath)
    } else {
      const nextBuf = readFileSync(srcPath)
      if (existsSync(dstPath) && !statSync(dstPath).isDirectory()) {
        const curBuf = readFileSync(dstPath)
        if (curBuf.equals(nextBuf)) continue
      }
      writeFileSync(dstPath, nextBuf)
    }
  }
}

/**
 * Copies Agent Bridge's unified runtime folders (`core/`, `opencode/`, `pi/`, and optional Claude/Codex folders)
 * into `runtimeDir`. Statusline, better-diff, tests, and CLI files are intentionally excluded.
 */
export function syncRuntimeFiles(sourceDir: string, runtimeDir: string, version?: string): void {
  const resolvedSource = resolve(sourceDir)
  const resolvedDest = resolve(runtimeDir)
  if (resolvedSource !== resolvedDest) {
    mkdirSync(resolvedDest, { recursive: true })
    for (const subdir of ['core', 'opencode', 'pi']) {
      const src = join(resolvedSource, subdir)
      const dst = join(resolvedDest, subdir)
      if (!existsSync(src)) {
        throw new Error(`Missing required Agent Bridge directory: ${src}`)
      }
      syncDirIncrementally(src, dst)
    }
    for (const optionalDir of ['claude', 'codex', '.claude-plugin', 'hooks']) {
      const src = join(resolvedSource, optionalDir)
      const dst = join(resolvedDest, optionalDir)
      if (!existsSync(src)) continue
      syncDirIncrementally(src, dst)
    }
  }
  if (version) {
    writeVersionStamp(resolvedDest, version)
  }
}

/**
 * Installs Agent Bridge as an auto-discovered Claude Code skills-dir plugin at
 * `~/.claude/skills/agent-bridge/` (auto-loads as `agent-bridge@skills-dir` on next Claude Code session).
 * NEVER modifies `~/.claude/settings.json`, keeping local proxy APIs and custom env settings 100% untouched.
 */
export function installClaudeSkillsDirPlugin(
  skillsPluginDir: string,
  runtimeDir: string,
): { pluginDir: string } {
  const resolvedDest = resolve(skillsPluginDir)
  const resolvedRuntime = resolve(runtimeDir)
  const manifestSrc = join(resolvedRuntime, '.claude-plugin', 'plugin.json')
  const hooksSrc = join(resolvedRuntime, 'hooks')
  const mcpMainUrl = pathToFileURL(join(resolvedRuntime, 'claude', 'main.ts')).href

  mkdirSync(join(resolvedDest, '.claude-plugin'), { recursive: true })
  mkdirSync(join(resolvedDest, 'claude'), { recursive: true })
  mkdirSync(join(resolvedDest, 'hooks'), { recursive: true })

  if (existsSync(manifestSrc)) {
    copyFileSync(manifestSrc, join(resolvedDest, '.claude-plugin', 'plugin.json'))
  }
  if (existsSync(hooksSrc)) {
    for (const file of ['hooks.json', 'register.ts']) {
      const srcFile = join(hooksSrc, file)
      if (existsSync(srcFile)) copyFileSync(srcFile, join(resolvedDest, 'hooks', file))
    }
  }
  writeFileSync(
    join(resolvedDest, 'claude', 'main.ts'),
    [
      '// Managed by Agent Bridge installer — auto-discovered by Claude Code (~/.claude/skills/agent-bridge).',
      '// Never touches ~/.claude/settings.json.',
      `await import(${JSON.stringify(mcpMainUrl)})`,
      '',
    ].join('\n'),
    'utf8',
  )
  return { pluginDir: resolvedDest }
}

export function uninstallClaudeSkillsDirPlugin(skillsPluginDir: string): { pluginDir: string; removed: boolean } {
  const resolvedDest = resolve(skillsPluginDir)
  if (!existsSync(resolvedDest)) return { pluginDir: resolvedDest, removed: false }
  rmSync(resolvedDest, { recursive: true, force: true })
  return { pluginDir: resolvedDest, removed: true }
}

/**
 * Installs Agent Bridge as an auto-discovered OpenCode v2 directory plugin at
 * `~/.config/opencode/plugins/agent-bridge/`.
 *
 * OpenCode auto-discovers both server (`exports["."]`) and TUI (`exports["./tui"]`)
 * from `~/.config/opencode/plugins/<dir>/` without relying on `opencode.json`, so
 * external config writers (such as Larp or provider setup scripts) overwriting
 * `opencode.json` can never disable Agent Bridge. Any legacy `opencode.json`
 * `plugins` entry is also removed so OpenCode never reports a duplicate plugin ID.
 */
export function installOpenCodeAutoPlugin(
  pluginDir: string,
  runtimeOpenCodeDir: string,
  opencodeConfigPath: string,
  version = '0.1.10',
): { configPath: string; pluginPath: string; backupPath?: string } {
  const resolvedPluginDir = resolve(pluginDir)
  const resolvedRuntimeDir = resolve(runtimeOpenCodeDir)
  const indexUrl = pathToFileURL(join(resolvedRuntimeDir, 'index.ts')).href
  const tuiUrl = pathToFileURL(join(resolvedRuntimeDir, 'tui.ts')).href

  mkdirSync(resolvedPluginDir, { recursive: true })
  const manifest = {
    name: 'claude-mods-agent-bridge-opencode',
    version,
    private: true,
    type: 'module',
    exports: {
      '.': './index.ts',
      './tui': './tui.ts',
    },
  }
  writeFileSync(join(resolvedPluginDir, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  writeFileSync(
    join(resolvedPluginDir, 'index.ts'),
    [
      '// Managed by Agent Bridge installer — auto-discovered by OpenCode v2.',
      '// Safe against external tools (e.g. Larp) overwriting opencode.json.',
      `export * from ${JSON.stringify(indexUrl)}`,
      `export { default } from ${JSON.stringify(indexUrl)}`,
      '',
    ].join('\n'),
    'utf8',
  )
  writeFileSync(
    join(resolvedPluginDir, 'tui.ts'),
    [
      '// Managed by Agent Bridge installer — auto-discovered by OpenCode v2 TUI.',
      `export * from ${JSON.stringify(tuiUrl)}`,
      `export { default } from ${JSON.stringify(tuiUrl)}`,
      '',
    ].join('\n'),
    'utf8',
  )

  // Clean up any legacy opencode.json registration so OpenCode never sees a duplicate plugin ID.
  let backupPath: string | undefined
  if (existsSync(opencodeConfigPath)) {
    try {
      const data = readJsonObject(opencodeConfigPath)
      const baseDir = dirname(opencodeConfigPath)
      const hasLegacy =
        Array.isArray(data.plugins) &&
        data.plugins.some((entry) => typeof entry === 'string' && isAgentBridgePath(entry, 'opencode', baseDir))
      if (hasLegacy) {
        backupPath = ensureBackup(opencodeConfigPath)
        unpatchOpenCodeConfig(opencodeConfigPath)
      }
    } catch {
      // Never fail auto-plugin installation if opencode.json is temporarily unparseable.
    }
  }

  return {
    configPath: resolvedPluginDir,
    pluginPath: normalizeConfigPath(resolvedPluginDir),
    ...(backupPath ? { backupPath } : {}),
  }
}

export function uninstallOpenCodeAutoPlugin(
  pluginDir: string,
  opencodeConfigPath: string,
): { configPath: string; removed: boolean } {
  let removedDir = false
  if (existsSync(pluginDir)) {
    rmSync(pluginDir, { recursive: true, force: true })
    removedDir = true
  }
  let removedLegacy = false
  if (existsSync(opencodeConfigPath)) {
    try {
      removedLegacy = unpatchOpenCodeConfig(opencodeConfigPath).removed
    } catch {
      // Ignore unreadable opencode.json during uninstall.
    }
  }
  return {
    configPath: removedDir ? resolve(pluginDir) : opencodeConfigPath,
    removed: removedDir || removedLegacy,
  }
}

export function patchOpenCodeConfig(
  configPath: string,
  pluginDir: string,
): { configPath: string; pluginPath: string; backupPath?: string } {
  const normalized = normalizeConfigPath(resolve(pluginDir))
  const backupPath = ensureBackup(configPath)
  const data = readJsonObject(configPath)
  const baseDir = dirname(configPath)
  const existing = Array.isArray(data.plugins) ? data.plugins.filter((entry): entry is string => typeof entry === 'string') : []
  const filtered = existing.filter((entry) => !isAgentBridgePath(entry, 'opencode', baseDir))
  filtered.push(normalized)
  data.plugins = filtered
  mkdirSync(dirname(configPath), { recursive: true })
  writeFileSync(configPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
  return { configPath, pluginPath: normalized, ...(backupPath ? { backupPath } : {}) }
}

export function unpatchOpenCodeConfig(configPath: string): { configPath: string; removed: boolean } {
  if (!existsSync(configPath)) return { configPath, removed: false }
  const data = readJsonObject(configPath)
  if (!Array.isArray(data.plugins)) return { configPath, removed: false }
  const baseDir = dirname(configPath)
  const before = data.plugins.length
  const next = data.plugins.filter(
    (entry) => !(typeof entry === 'string' && isAgentBridgePath(entry, 'opencode', baseDir)),
  )
  if (next.length === before) return { configPath, removed: false }
  data.plugins = next
  writeFileSync(configPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
  return { configPath, removed: true }
}

export function patchPiSettings(
  settingsPath: string,
  packageDir: string,
): { configPath: string; packagePath: string; backupPath?: string } {
  const normalized = normalizeConfigPath(resolve(packageDir))
  const backupPath = ensureBackup(settingsPath)
  const data = readJsonObject(settingsPath)
  const baseDir = dirname(settingsPath)
  const existing = Array.isArray(data.packages) ? data.packages.filter((entry): entry is string => typeof entry === 'string') : []
  const filtered = existing.filter((entry) => !isAgentBridgePath(entry, 'pi', baseDir))
  filtered.push(normalized)
  data.packages = filtered
  mkdirSync(dirname(settingsPath), { recursive: true })
  writeFileSync(settingsPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
  return { configPath: settingsPath, packagePath: normalized, ...(backupPath ? { backupPath } : {}) }
}

export function unpatchPiSettings(settingsPath: string): { configPath: string; removed: boolean } {
  if (!existsSync(settingsPath)) return { configPath: settingsPath, removed: false }
  const data = readJsonObject(settingsPath)
  if (!Array.isArray(data.packages)) return { configPath: settingsPath, removed: false }
  const baseDir = dirname(settingsPath)
  const before = data.packages.length
  const next = data.packages.filter(
    (entry) => !(typeof entry === 'string' && isAgentBridgePath(entry, 'pi', baseDir)),
  )
  if (next.length === before) return { configPath: settingsPath, removed: false }
  data.packages = next
  writeFileSync(settingsPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
  return { configPath: settingsPath, removed: true }
}

export interface InstallAgentBridgeOptions {
  reloadOpenCode?: boolean
  version?: string
  /** Test/override hook for Claude Code CLI detection (`claude --version`). */
  claudeInstalledOverride?: boolean
  /** Test/override hook for Codex CLI detection (`codex --version`). */
  codexInstalledOverride?: boolean
  /** Skips spawning external `codex-shim`, model probes, and background daemons (used in unit tests). */
  skipExternalTools?: boolean
  /** Pre-fetched Antigravity models to register in `~/.codex-shim/models.json`. */
  antigravityModels?: readonly ModelOption[]
  /** Pre-fetched Kiro models to register in `~/.codex-shim/models.json`. */
  kiroModels?: readonly ModelOption[]
}

export async function installAgentBridge(
  target: InstallTarget,
  paths: InstallerPaths = resolveInstallerPaths(),
  options: InstallAgentBridgeOptions = {},
): Promise<InstallResult> {
  const sourceDir = paths.runtimeSourceDir ?? resolveRuntimeSourceDir()
  syncRuntimeFiles(sourceDir, paths.runtimeDir, options.version)
  if (options.version) {
    writeVersionStamp(paths.bridgeHome, options.version)
  }

  const warnings: string[] = []
  let opencode: InstallResult['opencode']
  let pi: InstallResult['pi']
  let claude: InstallResult['claude']
  let codex: InstallResult['codex']

  if (target === 'all' || target === 'opencode') {
    const installed = installOpenCodeAutoPlugin(
      paths.opencodePluginDir,
      join(paths.runtimeDir, 'opencode'),
      paths.opencodeConfigPath,
      options.version,
    )
    let reloaded = false
    if (options.reloadOpenCode !== false) {
      const reloadRes = await runCommandQuick('opencode', ['reload'], 5_000)
      reloaded = reloadRes.ok
      if (!reloaded) {
        warnings.push('OpenCode was not reloaded automatically (restart OpenCode or run `opencode reload`).')
      }
    }
    opencode = { ...installed, reloaded }
  }

  if (target === 'all' || target === 'pi') {
    pi = patchPiSettings(paths.piSettingsPath, join(paths.runtimeDir, 'pi'))
  }

  if (target === 'all' || target === 'claude') {
    const claudeDetected = options.claudeInstalledOverride ?? (await probeBinary('claude')).installed
    if (!claudeDetected) {
      claude = {
        skipped: true,
        reason: 'Claude Code CLI (`claude`) was not detected on PATH — skipped Claude Code plugin setup.',
      }
    } else {
      const existingClaude = inspectHostConfigs(paths).claudeConfig
      if (existingClaude.installMode === 'marketplace') {
        claude = {
          skipped: false,
          mode: 'marketplace',
          pluginDir: existingClaude.registeredPath ?? paths.claudeInstalledPluginsPath,
        }
      } else {
        const installed = installClaudeSkillsDirPlugin(paths.claudeSkillsPluginDir, paths.runtimeDir)
        claude = {
          skipped: false,
          mode: 'skills-dir',
          pluginDir: installed.pluginDir,
        }
      }
    }
  }

  if (target === 'all' || target === 'codex') {
    const codexDetected = options.codexInstalledOverride ?? (await probeBinary('codex')).installed
    if (!codexDetected) {
      codex = {
        skipped: true,
        reason: 'Codex CLI (`codex`) was not detected on PATH — skipped Codex & codex-shim setup.',
      }
    } else {
      let shimInstalled = false
      if (!options.skipExternalTools) {
        const shim = await ensureCodexShimInstalled()
        shimInstalled = shim.installed
        if (!shim.installed && shim.error) {
          warnings.push(shim.error)
        }
      }

      let agyModels = options.antigravityModels
      let kiroModels = options.kiroModels
      if (!options.skipExternalTools && (!agyModels || !kiroModels)) {
        const probeBridge = createAgentBridge({
          antigravity: { profileDir: paths.antigravityProfileDir },
        })
        try {
          const [agyStatus, kiroStatus] = await Promise.all([
            agyModels ? Promise.resolve(undefined) : probeBridge.antigravity.status().catch(() => undefined),
            kiroModels ? Promise.resolve(undefined) : probeBridge.kiro.status().catch(() => undefined),
          ])
          if (!agyModels && agyStatus?.signedIn && agyStatus.models) agyModels = agyStatus.models
          if (!kiroModels && kiroStatus?.signedIn && kiroStatus.models) kiroModels = kiroStatus.models
        } finally {
          await probeBridge.closeAll().catch(() => undefined)
        }
      }

      const entries = buildCodexShimModelEntries({
        antigravityModels: agyModels,
        kiroModels,
      })
      const merged = mergeCodexShimModels(paths.codexShimModelsPath, entries, {
        replaceLegacyOmniKiro: true,
      })
      const mcp = patchCodexMcpConfig(paths.codexConfigPath, join(paths.runtimeDir, 'claude', 'main.ts'))

      let shimGenerated = false
      let bridgeStarted = false
      if (!options.skipExternalTools) {
        if (shimInstalled) {
          const existingToml = existsSync(paths.codexConfigPath) ? readFileSync(paths.codexConfigPath, 'utf8') : ''
          const alreadyConfiguredShim =
            existingToml.includes('# >>> codex-shim managed >>>') || existingToml.includes('[model_providers.codex_shim]')
          const genRes = await runCommandQuick(
            'codex-shim',
            [alreadyConfiguredShim ? 'generate' : 'enable'],
            20_000,
          )
          shimGenerated = genRes.ok
          if (!genRes.ok) {
            warnings.push(
              `codex-shim ${alreadyConfiguredShim ? 'generate' : 'enable'} did not finish cleanly — run \`codex-shim generate\` manually after starting codex-shim.`,
            )
          } else if (alreadyConfiguredShim) {
            const shimStatus = await runCommandQuick('codex-shim', ['status'], 4_000)
            if (!shimStatus.ok || /stopped/i.test(shimStatus.output)) {
              await runCommandQuick('codex-shim', ['--port', '8765', 'start'], 10_000)
            }
          }
          if (shimGenerated) {
            // Restart Codex's managed app-server daemon so running Codex CLI/Desktop reloads `custom_model_catalog.json`.
            await runCommandQuick('codex', ['app-server', 'daemon', 'restart'], 10_000)
          }
        }
        bridgeStarted = await startCodexBridgeDaemon(paths.runtimeDir, paths.codexBridgePidPath)
        if (!bridgeStarted) {
          warnings.push(
            'Start the Codex ACP bridge anytime with `agent-bridge --codex-bridge start` (listens on 127.0.0.1:18765).',
          )
        }
      }

      codex = {
        skipped: false,
        configPath: mcp.configPath,
        modelsJsonPath: merged.modelsJsonPath,
        addedModels: merged.addedCount,
        preservedModels: merged.preservedCount,
        shimInstalled,
        shimGenerated,
        bridgeStarted,
        ...(merged.backupPath ? { backupPath: merged.backupPath } : {}),
      }
    }
  }

  return {
    runtimeDir: paths.runtimeDir,
    ...(opencode ? { opencode } : {}),
    ...(pi ? { pi } : {}),
    ...(claude ? { claude } : {}),
    ...(codex ? { codex } : {}),
    warnings,
  }
}

export async function uninstallAgentBridge(
  target: InstallTarget,
  paths: InstallerPaths = resolveInstallerPaths(),
  options: { removeRuntime?: boolean; reloadOpenCode?: boolean } = {},
): Promise<UninstallResult> {
  let opencode: UninstallResult['opencode']
  let pi: UninstallResult['pi']
  let claude: UninstallResult['claude']
  let codex: UninstallResult['codex']

  if (target === 'all' || target === 'opencode') {
    const removed = uninstallOpenCodeAutoPlugin(paths.opencodePluginDir, paths.opencodeConfigPath)
    let reloaded = false
    if (removed.removed && options.reloadOpenCode !== false) {
      const reloadRes = await runCommandQuick('opencode', ['reload'], 5_000)
      reloaded = reloadRes.ok
    }
    opencode = { ...removed, reloaded }
  }

  if (target === 'all' || target === 'pi') {
    pi = unpatchPiSettings(paths.piSettingsPath)
  }

  if (target === 'all' || target === 'claude') {
    const state = inspectHostConfigs(paths).claudeConfig
    const removed = uninstallClaudeSkillsDirPlugin(paths.claudeSkillsPluginDir)
    claude = {
      ...removed,
      ...(state.installMode === 'marketplace' ? { marketplaceManaged: true } : {}),
    }
  }

  if (target === 'all' || target === 'codex') {
    const removedMcp = unpatchCodexMcpConfig(paths.codexConfigPath).removed
    const removedModels = removeCodexShimModels(paths.codexShimModelsPath).removedCount
    const bridgeStopped = stopCodexBridgeDaemon(paths.codexBridgePidPath)
    codex = {
      configPath: paths.codexConfigPath,
      modelsJsonPath: paths.codexShimModelsPath,
      removedMcp,
      removedModels,
      bridgeStopped,
    }
  }

  let runtimeRemoved = false
  if (options.removeRuntime && target === 'all' && existsSync(paths.runtimeDir)) {
    rmSync(paths.runtimeDir, { recursive: true, force: true })
    runtimeRemoved = true
  }

  return {
    ...(opencode ? { opencode } : {}),
    ...(pi ? { pi } : {}),
    ...(claude ? { claude } : {}),
    ...(codex ? { codex } : {}),
    runtimeRemoved,
  }
}

/**
 * Detects whether OpenCode, Pi, Claude Code, and/or Codex already have Agent Bridge configured and updates ONLY the
 * installed host(s) when `currentVersion` is newer than the installed runtime (or `force` is true).
 * Returns `up-to-date` without modifying configs when already on the latest version.
 */
export async function updateInstalledAgentBridge(
  currentVersion: string,
  paths: InstallerPaths = resolveInstallerPaths(),
  options: { force?: boolean; reloadOpenCode?: boolean; skipExternalTools?: boolean } = {},
): Promise<UpdateCheckOutcome> {
  const { opencodeConfig, piConfig, claudeConfig, codexConfig } = inspectHostConfigs(paths)
  const targets: ('opencode' | 'pi' | 'claude' | 'codex')[] = []
  if (opencodeConfig.installed) targets.push('opencode')
  if (piConfig.installed) targets.push('pi')
  if (claudeConfig.installed) targets.push('claude')
  if (codexConfig.installed) targets.push('codex')

  if (targets.length === 0) {
    return { status: 'not-installed', currentVersion, targets }
  }

  const runtimeExists =
    existsSync(join(paths.runtimeDir, 'core', 'bridge.ts')) &&
    existsSync(join(paths.runtimeDir, 'opencode', 'package.json')) &&
    existsSync(join(paths.runtimeDir, 'pi', 'package.json'))
  const previousVersion = readVersionStamp(paths.runtimeDir)?.version ?? readVersionStamp(paths.bridgeHome)?.version

  const expectedPiPath = normalizeConfigPath(resolve(join(paths.runtimeDir, 'pi'))).toLowerCase()
  const openCodeOnAutoDir =
    !opencodeConfig.installed || opencodeConfig.installMode === 'directory'
  const piOnRuntime =
    !piConfig.installed ||
    normalizeConfigPath(resolve(dirname(paths.piSettingsPath), piConfig.registeredPath ?? '')).toLowerCase() ===
      expectedPiPath

  const alreadyLatest =
    !options.force &&
    runtimeExists &&
    openCodeOnAutoDir &&
    piOnRuntime &&
    previousVersion !== undefined &&
    compareSemver(previousVersion, currentVersion) >= 0

  if (alreadyLatest) {
    return { status: 'up-to-date', previousVersion, currentVersion, targets }
  }

  let result: InstallResult | undefined
  if (targets.length === 4) {
    result = await installAgentBridge('all', paths, {
      reloadOpenCode: options.reloadOpenCode,
      version: currentVersion,
      skipExternalTools: options.skipExternalTools,
      claudeInstalledOverride: true,
      codexInstalledOverride: true,
    })
  } else {
    const warnings: string[] = []
    const combined: InstallResult = { runtimeDir: paths.runtimeDir, warnings }
    for (const target of targets) {
      const partial = await installAgentBridge(target, paths, {
        reloadOpenCode: options.reloadOpenCode,
        version: currentVersion,
        skipExternalTools: options.skipExternalTools,
        ...(target === 'claude' ? { claudeInstalledOverride: true } : {}),
        ...(target === 'codex' ? { codexInstalledOverride: true } : {}),
      })
      if (partial.opencode) combined.opencode = partial.opencode
      if (partial.pi) combined.pi = partial.pi
      if (partial.claude) combined.claude = partial.claude
      if (partial.codex) combined.codex = partial.codex
      warnings.push(...partial.warnings)
    }
    result = combined
  }

  return {
    status: 'updated',
    ...(previousVersion ? { previousVersion } : {}),
    currentVersion,
    targets,
    result,
  }
}
