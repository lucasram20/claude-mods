import { spawn } from 'node:child_process'
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export type InstallTarget = 'all' | 'opencode' | 'pi'

export interface BinaryCheck {
  installed: boolean
  version?: string
}

export interface HostConfigState {
  configPath: string
  configExists: boolean
  installed: boolean
  registeredPath?: string
  /** OpenCode install strategy: auto-discovered `~/.config/opencode/plugins/agent-bridge` vs legacy `opencode.json`. */
  installMode?: 'directory' | 'legacy-config'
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
  opencodeConfig: HostConfigState
  piConfig: HostConfigState
}

export interface UpdateCheckOutcome {
  status: 'not-installed' | 'up-to-date' | 'updated'
  previousVersion?: string
  currentVersion: string
  targets: ('opencode' | 'pi')[]
  result?: InstallResult
}

export interface InstallResult {
  runtimeDir: string
  opencode?: { configPath: string; pluginPath: string; backupPath?: string; reloaded: boolean }
  pi?: { configPath: string; packagePath: string; backupPath?: string }
  warnings: string[]
}

export interface UninstallResult {
  opencode?: { configPath: string; removed: boolean; reloaded: boolean }
  pi?: { configPath: string; removed: boolean }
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
  return {
    homeDir: home,
    bridgeHome,
    runtimeDir: join(bridgeHome, 'runtime'),
    antigravityProfileDir: join(bridgeHome, 'antigravity'),
    opencodeConfigPath,
    opencodePluginDir,
    piSettingsPath,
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

  return {
    opencodeConfig: inspectOpenCode(),
    piConfig: inspectPi(),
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
  const [opencodeBin, piBin, agyBin, kiroBin, claudeBin] = await Promise.all([
    probeBinary('opencode'),
    probeBinary('pi'),
    probeBinary('agy'),
    probeBinary('kiro-cli'),
    probeBinary('claude'),
  ])
  const { opencodeConfig, piConfig } = inspectHostConfigs(paths)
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
    opencodeConfig,
    piConfig,
  }
}

/**
 * Copies Agent Bridge's unified runtime folders (`core/`, `opencode/`, `pi/`, and optional Claude Code plugin folders)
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
      rmSync(dst, { recursive: true, force: true })
      cpSync(src, dst, { recursive: true })
    }
    for (const optionalDir of ['claude', '.claude-plugin', 'commands']) {
      const src = join(resolvedSource, optionalDir)
      const dst = join(resolvedDest, optionalDir)
      if (!existsSync(src)) continue
      rmSync(dst, { recursive: true, force: true })
      cpSync(src, dst, { recursive: true })
    }
  }
  if (version) {
    writeVersionStamp(resolvedDest, version)
  }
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
  version = '0.1.3',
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

export async function installAgentBridge(
  target: InstallTarget,
  paths: InstallerPaths = resolveInstallerPaths(),
  options: { reloadOpenCode?: boolean; version?: string } = {},
): Promise<InstallResult> {
  const sourceDir = paths.runtimeSourceDir ?? resolveRuntimeSourceDir()
  syncRuntimeFiles(sourceDir, paths.runtimeDir, options.version)
  if (options.version) {
    writeVersionStamp(paths.bridgeHome, options.version)
  }

  const warnings: string[] = []
  let opencode: InstallResult['opencode']
  let pi: InstallResult['pi']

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

  return {
    runtimeDir: paths.runtimeDir,
    ...(opencode ? { opencode } : {}),
    ...(pi ? { pi } : {}),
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

  let runtimeRemoved = false
  if (options.removeRuntime && target === 'all' && existsSync(paths.runtimeDir)) {
    rmSync(paths.runtimeDir, { recursive: true, force: true })
    runtimeRemoved = true
  }

  return {
    ...(opencode ? { opencode } : {}),
    ...(pi ? { pi } : {}),
    runtimeRemoved,
  }
}

/**
 * Detects whether OpenCode and/or Pi already have Agent Bridge configured and updates ONLY the
 * installed host(s) when `currentVersion` is newer than the installed runtime (or `force` is true).
 * Returns `up-to-date` without modifying configs when already on the latest version.
 */
export async function updateInstalledAgentBridge(
  currentVersion: string,
  paths: InstallerPaths = resolveInstallerPaths(),
  options: { force?: boolean; reloadOpenCode?: boolean } = {},
): Promise<UpdateCheckOutcome> {
  const { opencodeConfig, piConfig } = inspectHostConfigs(paths)
  const targets: ('opencode' | 'pi')[] = []
  if (opencodeConfig.installed) targets.push('opencode')
  if (piConfig.installed) targets.push('pi')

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

  const target: InstallTarget = targets.length === 2 ? 'all' : targets[0]!
  const result = await installAgentBridge(target, paths, {
    reloadOpenCode: options.reloadOpenCode,
    version: currentVersion,
  })
  return {
    status: 'updated',
    ...(previousVersion ? { previousVersion } : {}),
    currentVersion,
    targets,
    result,
  }
}
