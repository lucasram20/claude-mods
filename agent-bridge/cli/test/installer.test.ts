import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test, type TestContext } from 'node:test'
import {
  compareSemver,
  inspectHostConfigs,
  installAgentBridge,
  patchOpenCodeConfig,
  patchPiSettings,
  readVersionStamp,
  resolveInstallerPaths,
  uninstallAgentBridge,
  unpatchOpenCodeConfig,
  unpatchPiSettings,
  updateInstalledAgentBridge,
} from '../src/installer.ts'

const BRIDGE_ROOT = resolve(import.meta.dirname, '..', '..')
const DIST_CLI = resolve(import.meta.dirname, '..', 'dist', 'cli.mjs')

function makeSandbox(context: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'agent-bridge-cli-test-'))
  const home = join(root, 'home')
  mkdirSync(home, { recursive: true })
  context.after(() => rmSync(root, { recursive: true, force: true }))
  const paths = {
    ...resolveInstallerPaths({}, home),
    runtimeSourceDir: BRIDGE_ROOT,
  }
  return { root, home, paths }
}

test('installs ONLY agent-bridge runtime (core/opencode/pi) and safely patches OpenCode and Pi with backups', async (context) => {
  const { paths } = makeSandbox(context)

  // Seed pre-existing OpenCode & Pi configs to verify existing plugins/packages/keys are preserved.
  mkdirSync(join(paths.homeDir, '.config', 'opencode'), { recursive: true })
  writeFileSync(
    paths.opencodeConfigPath,
    JSON.stringify({ theme: 'dark', plugins: ['existing-plugin'] }, null, 2),
    'utf8',
  )
  mkdirSync(join(paths.homeDir, '.pi', 'agent'), { recursive: true })
  writeFileSync(
    paths.piSettingsPath,
    JSON.stringify({ theme: 'dark', packages: ['npm:some-other-pkg'] }, null, 2),
    'utf8',
  )

  const res = await installAgentBridge('all', paths, { reloadOpenCode: false })

  // Runtime contains ONLY core, opencode, pi — never statusline or better-diff.
  assert.equal(existsSync(join(res.runtimeDir, 'core', 'bridge.ts')), true)
  assert.equal(existsSync(join(res.runtimeDir, 'opencode', 'index.ts')), true)
  assert.equal(existsSync(join(res.runtimeDir, 'pi', 'index.ts')), true)
  assert.equal(existsSync(join(res.runtimeDir, 'statusline')), false)
  assert.equal(existsSync(join(res.runtimeDir, 'better-diff')), false)
  assert.equal(existsSync(join(res.runtimeDir, 'server')), false)

  // OpenCode config preserved + backed up.
  assert.equal(existsSync(`${paths.opencodeConfigPath}.bak-pre-agent-bridge`), true)
  const oc = JSON.parse(readFileSync(paths.opencodeConfigPath, 'utf8')) as { theme: string; plugins: string[] }
  assert.equal(oc.theme, 'dark')
  assert.equal(oc.plugins[0], 'existing-plugin')
  assert.equal(oc.plugins.length, 2)
  assert.match(oc.plugins[1]!, /\/runtime\/opencode$/)

  // Pi settings preserved + backed up.
  assert.equal(existsSync(`${paths.piSettingsPath}.bak-pre-agent-bridge`), true)
  const pi = JSON.parse(readFileSync(paths.piSettingsPath, 'utf8')) as { theme: string; packages: string[] }
  assert.equal(pi.theme, 'dark')
  assert.equal(pi.packages[0], 'npm:some-other-pkg')
  assert.equal(pi.packages.length, 2)
  assert.match(pi.packages[1]!, /\/runtime\/pi$/)

  // Re-installing is idempotent (no duplicate entries).
  await installAgentBridge('all', paths, { reloadOpenCode: false })
  const ocSecond = JSON.parse(readFileSync(paths.opencodeConfigPath, 'utf8')) as { plugins: string[] }
  const piSecond = JSON.parse(readFileSync(paths.piSettingsPath, 'utf8')) as { packages: string[] }
  assert.equal(ocSecond.plugins.length, 2)
  assert.equal(piSecond.packages.length, 2)

  // Host inspection detects both installations.
  const state = inspectHostConfigs(paths)
  assert.equal(state.opencodeConfig.installed, true)
  assert.equal(state.piConfig.installed, true)

  // Uninstalling removes ONLY Agent Bridge entries and keeps existing user plugins/packages intact.
  const un = await uninstallAgentBridge('all', paths, { removeRuntime: true, reloadOpenCode: false })
  assert.equal(un.opencode?.removed, true)
  assert.equal(un.pi?.removed, true)
  assert.equal(un.runtimeRemoved, true)
  assert.equal(existsSync(paths.runtimeDir), false)

  const ocAfter = JSON.parse(readFileSync(paths.opencodeConfigPath, 'utf8')) as { plugins: string[] }
  const piAfter = JSON.parse(readFileSync(paths.piSettingsPath, 'utf8')) as { packages: string[] }
  assert.deepEqual(ocAfter.plugins, ['existing-plugin'])
  assert.deepEqual(piAfter.packages, ['npm:some-other-pkg'])
})

test('replaces older relative repo paths cleanly when upgrading to runtime install', (context) => {
  const { paths } = makeSandbox(context)
  mkdirSync(join(paths.homeDir, '.config', 'opencode'), { recursive: true })
  writeFileSync(
    paths.opencodeConfigPath,
    JSON.stringify({ plugins: ['C:/Projects/claude-mods/agent-bridge/opencode'] }),
    'utf8',
  )
  mkdirSync(join(paths.homeDir, '.pi', 'agent'), { recursive: true })
  writeFileSync(
    paths.piSettingsPath,
    JSON.stringify({ packages: ['../../Desktop/Projects/claude-mods/agent-bridge/pi'] }),
    'utf8',
  )

  patchOpenCodeConfig(paths.opencodeConfigPath, join(paths.runtimeDir, 'opencode'))
  patchPiSettings(paths.piSettingsPath, join(paths.runtimeDir, 'pi'))

  const oc = JSON.parse(readFileSync(paths.opencodeConfigPath, 'utf8')) as { plugins: string[] }
  const pi = JSON.parse(readFileSync(paths.piSettingsPath, 'utf8')) as { packages: string[] }
  assert.equal(oc.plugins.length, 1)
  assert.equal(pi.packages.length, 1)

  assert.equal(unpatchOpenCodeConfig(paths.opencodeConfigPath).removed, true)
  assert.equal(unpatchPiSettings(paths.piSettingsPath).removed, true)
})

test('built standalone CLI bundle executes --help and --version cleanly with zero external deps', () => {
  assert.equal(existsSync(DIST_CLI), true, 'Expected dist/cli.mjs to be built before running tests')
  const help = execFileSync(process.execPath, [DIST_CLI, '--help'], { encoding: 'utf8', windowsHide: true })
  assert.match(help, /Antigravity & Kiro ACP/i)
  assert.match(help, /--install/)
  assert.match(help, /--update/)
  const version = execFileSync(process.execPath, [DIST_CLI, '--version'], { encoding: 'utf8', windowsHide: true }).trim()
  assert.match(version, /^\d+\.\d+\.\d+/)
})

test('bootstrap install scripts have no UTF-8 BOM (prevents PowerShell irm|iex hang) and clean line endings', () => {
  const ps1 = readFileSync(resolve(import.meta.dirname, '..', 'install.ps1'))
  assert.equal(
    ps1[0] === 0xef && ps1[1] === 0xbb && ps1[2] === 0xbf,
    false,
    'install.ps1 must not start with a UTF-8 BOM (breaks irm | iex in PowerShell 5.1)',
  )
  const sh = readFileSync(resolve(import.meta.dirname, '..', 'install.sh'))
  assert.equal(sh[0] === 0xef && sh[1] === 0xbb && sh[2] === 0xbf, false, 'install.sh must not have a UTF-8 BOM')
  assert.equal(sh.includes(0x0d), false, 'install.sh must use LF line endings for macOS and Linux')
})

test('detects installed OpenCode/Pi host(s) and updates only when a newer version is available', async (context) => {
  const { paths } = makeSandbox(context)

  assert.equal(compareSemver('0.1.1', '0.1.0'), 1)
  assert.equal(compareSemver('0.1.1', '0.1.1'), 0)
  assert.equal(compareSemver('0.1.0', '0.2.0'), -1)

  // Fresh machine -> not installed yet.
  const fresh = await updateInstalledAgentBridge('0.1.0', paths, { reloadOpenCode: false })
  assert.equal(fresh.status, 'not-installed')
  assert.deepEqual(fresh.targets, [])

  // Install OpenCode ONLY at v0.1.0.
  await installAgentBridge('opencode', paths, { reloadOpenCode: false, version: '0.1.0' })
  assert.equal(readVersionStamp(paths.runtimeDir)?.version, '0.1.0')

  // Re-running at v0.1.0 reports up-to-date and does not install Pi.
  const same = await updateInstalledAgentBridge('0.1.0', paths, { reloadOpenCode: false })
  assert.equal(same.status, 'up-to-date')
  assert.deepEqual(same.targets, ['opencode'])
  assert.equal(existsSync(paths.piSettingsPath), false)

  // Newer version v0.1.1 updates ONLY OpenCode (still leaves Pi untouched).
  const upgraded = await updateInstalledAgentBridge('0.1.1', paths, { reloadOpenCode: false })
  assert.equal(upgraded.status, 'updated')
  assert.equal(upgraded.previousVersion, '0.1.0')
  assert.equal(upgraded.currentVersion, '0.1.1')
  assert.deepEqual(upgraded.targets, ['opencode'])
  assert.equal(readVersionStamp(paths.runtimeDir)?.version, '0.1.1')
  assert.equal(existsSync(paths.piSettingsPath), false)

  // Now v0.1.1 is up-to-date again.
  const afterUpgrade = await updateInstalledAgentBridge('0.1.1', paths, { reloadOpenCode: false })
  assert.equal(afterUpgrade.status, 'up-to-date')
})
