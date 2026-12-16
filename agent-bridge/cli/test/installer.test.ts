import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test, type TestContext } from 'node:test'
import {
  inspectHostConfigs,
  installAgentBridge,
  patchOpenCodeConfig,
  patchPiSettings,
  resolveInstallerPaths,
  uninstallAgentBridge,
  unpatchOpenCodeConfig,
  unpatchPiSettings,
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
  const version = execFileSync(process.execPath, [DIST_CLI, '--version'], { encoding: 'utf8', windowsHide: true }).trim()
  assert.match(version, /^\d+\.\d+\.\d+/)
})
