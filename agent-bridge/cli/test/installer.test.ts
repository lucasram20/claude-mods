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
  installOpenCodeAutoPlugin,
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

test('installs unified agent-bridge runtime (core/opencode/pi/claude) and safely patches OpenCode and Pi with backups', async (context) => {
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

  const res = await installAgentBridge('all', paths, {
    reloadOpenCode: false,
    version: '0.1.10',
    claudeInstalledOverride: false,
    codexInstalledOverride: false,
  })

  // Runtime contains unified agent-bridge folders — never statusline, better-diff, legacy server/, or legacy commands/.
  assert.equal(existsSync(join(res.runtimeDir, 'core', 'bridge.ts')), true)
  assert.equal(existsSync(join(res.runtimeDir, 'opencode', 'index.ts')), true)
  assert.equal(existsSync(join(res.runtimeDir, 'pi', 'index.ts')), true)
  assert.equal(existsSync(join(res.runtimeDir, 'claude', 'main.ts')), true)
  assert.equal(existsSync(join(res.runtimeDir, 'codex', 'server.ts')), true)
  assert.equal(existsSync(join(res.runtimeDir, 'codex', 'models.ts')), true)
  assert.equal(existsSync(join(res.runtimeDir, '.claude-plugin', 'plugin.json')), true)
  assert.equal(existsSync(join(res.runtimeDir, 'hooks', 'register.ts')), true)
  assert.equal(existsSync(join(res.runtimeDir, 'hooks', 'hooks.json')), true)
  assert.equal(existsSync(join(res.runtimeDir, 'commands')), false)
  assert.equal(existsSync(join(res.runtimeDir, 'statusline')), false)
  assert.equal(existsSync(join(res.runtimeDir, 'better-diff')), false)
  assert.equal(existsSync(join(res.runtimeDir, 'server')), false)

  // When claude or codex CLI is not installed, their setup is skipped cleanly without creating ~/.claude or ~/.codex.
  assert.equal(res.claude?.skipped, true)
  assert.equal(existsSync(paths.claudeSkillsPluginDir), false)
  assert.equal(res.codex?.skipped, true)
  assert.equal(existsSync(paths.codexConfigPath), false)
  assert.equal(existsSync(paths.codexShimModelsPath), false)

  // OpenCode installs as an auto-discovered directory plugin under ~/.config/opencode/plugins/agent-bridge/
  // and leaves opencode.json untouched (immune to Larp/provider scripts overwriting opencode.json).
  assert.equal(existsSync(join(paths.opencodePluginDir, 'package.json')), true)
  assert.equal(existsSync(join(paths.opencodePluginDir, 'index.ts')), true)
  assert.equal(existsSync(join(paths.opencodePluginDir, 'tui.ts')), true)
  const oc = JSON.parse(readFileSync(paths.opencodeConfigPath, 'utf8')) as { theme: string; plugins: string[] }
  assert.equal(oc.theme, 'dark')
  assert.deepEqual(oc.plugins, ['existing-plugin'])

  // Pi settings preserved + backed up.
  assert.equal(existsSync(`${paths.piSettingsPath}.bak-pre-agent-bridge`), true)
  const pi = JSON.parse(readFileSync(paths.piSettingsPath, 'utf8')) as { theme: string; packages: string[] }
  assert.equal(pi.theme, 'dark')
  assert.equal(pi.packages[0], 'npm:some-other-pkg')
  assert.equal(pi.packages.length, 2)
  assert.match(pi.packages[1]!, /\/runtime\/pi$/)

  // Re-installing is idempotent (no duplicate entries).
  await installAgentBridge('all', paths, {
    reloadOpenCode: false,
    claudeInstalledOverride: false,
    codexInstalledOverride: false,
  })
  const ocSecond = JSON.parse(readFileSync(paths.opencodeConfigPath, 'utf8')) as { plugins: string[] }
  const piSecond = JSON.parse(readFileSync(paths.piSettingsPath, 'utf8')) as { packages: string[] }
  assert.deepEqual(ocSecond.plugins, ['existing-plugin'])
  assert.equal(piSecond.packages.length, 2)

  // Host inspection detects both installations (and OpenCode stays installed even if Larp overwrites opencode.json!).
  writeFileSync(paths.opencodeConfigPath, JSON.stringify({ providers: { larp: { name: 'Larp' } } }, null, 2), 'utf8')
  const state = inspectHostConfigs(paths)
  assert.equal(state.opencodeConfig.installed, true)
  assert.equal(state.opencodeConfig.installMode, 'directory')
  assert.equal(state.piConfig.installed, true)

  // Uninstalling removes ONLY Agent Bridge and keeps Larp/existing user plugins/packages intact.
  const un = await uninstallAgentBridge('all', paths, { removeRuntime: true, reloadOpenCode: false })
  assert.equal(un.opencode?.removed, true)
  assert.equal(un.pi?.removed, true)
  assert.equal(un.runtimeRemoved, true)
  assert.equal(existsSync(paths.opencodePluginDir), false)
  assert.equal(existsSync(paths.runtimeDir), false)

  const ocAfter = JSON.parse(readFileSync(paths.opencodeConfigPath, 'utf8')) as { providers: { larp: { name: string } } }
  const piAfter = JSON.parse(readFileSync(paths.piSettingsPath, 'utf8')) as { packages: string[] }
  assert.equal(ocAfter.providers.larp.name, 'Larp')
  assert.deepEqual(piAfter.packages, ['npm:some-other-pkg'])
})

test('migrates legacy opencode.json plugin entry to auto-discovered plugins/agent-bridge without duplicates', async (context) => {
  const { paths } = makeSandbox(context)
  mkdirSync(join(paths.homeDir, '.config', 'opencode'), { recursive: true })
  writeFileSync(
    paths.opencodeConfigPath,
    JSON.stringify({
      providers: { larp: { name: 'Larp' }, explabs: { name: 'Explabs' } },
      plugins: ['existing-plugin', 'C:/Users/demo/.agent-bridge/runtime/opencode'],
    }),
    'utf8',
  )

  // Inspect detects legacy-config install.
  const before = inspectHostConfigs(paths)
  assert.equal(before.opencodeConfig.installed, true)
  assert.equal(before.opencodeConfig.installMode, 'legacy-config')

  // Installing/updating migrates to auto-discovered directory plugin and strips legacy opencode.json entry.
  const migrated = await updateInstalledAgentBridge('0.1.10', paths, { reloadOpenCode: false })
  assert.equal(migrated.status, 'updated')
  assert.deepEqual(migrated.targets, ['opencode'])
  assert.equal(existsSync(join(paths.opencodePluginDir, 'package.json')), true)
  assert.equal(existsSync(`${paths.opencodeConfigPath}.bak-pre-agent-bridge`), true)

  const oc = JSON.parse(readFileSync(paths.opencodeConfigPath, 'utf8')) as {
    providers: Record<string, unknown>
    plugins: string[]
  }
  assert.deepEqual(Object.keys(oc.providers).sort(), ['explabs', 'larp'])
  assert.deepEqual(oc.plugins, ['existing-plugin'])

  const after = inspectHostConfigs(paths)
  assert.equal(after.opencodeConfig.installed, true)
  assert.equal(after.opencodeConfig.installMode, 'directory')

  // Explicit helper call also keeps package.json valid.
  installOpenCodeAutoPlugin(paths.opencodePluginDir, join(paths.runtimeDir, 'opencode'), paths.opencodeConfigPath, '0.1.10')
  const manifest = JSON.parse(readFileSync(join(paths.opencodePluginDir, 'package.json'), 'utf8')) as {
    version: string
    exports: Record<string, string>
  }
  assert.equal(manifest.version, '0.1.10')
  assert.equal(manifest.exports['.'], './index.ts')
  assert.equal(manifest.exports['./tui'], './tui.ts')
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
  assert.match(help, /Antigravity, Kiro, Claude Code & Codex/i)
  assert.match(help, /--install/)
  assert.match(help, /--update/)
  assert.match(help, /--codex-bridge/)
  const version = execFileSync(process.execPath, [DIST_CLI, '--version'], { encoding: 'utf8', windowsHide: true }).trim()
  assert.match(version, /^\d+\.\d+\.\d+/)
})

test('installs Codex via codex-shim when codex CLI is detected, preserves larp/codex_shim config, and uninstalls cleanly', async (context) => {
  const { paths } = makeSandbox(context)

  mkdirSync(join(paths.homeDir, '.codex-shim'), { recursive: true })
  writeFileSync(
    paths.codexShimModelsPath,
    JSON.stringify({
      models: [
        {
          slug: 'larp-custom-openai-daybreak-red',
          model: 'larp/daybreak-red',
          display_name: 'Larp Daybreak Red',
          provider: 'openai-responses',
          base_url: 'http://127.0.0.1:47899/v1',
          api_key: 'larp-key',
          max_context_limit: 1_000_000,
        },
        {
          slug: 'omni-kiro-claude-sonnet-5',
          model: 'kr/claude-sonnet-5',
          display_name: 'Kiro — Claude Sonnet 5',
          provider: 'generic-chat-completion-api',
          base_url: 'http://127.0.0.1:20128/v1',
          api_key: 'omni-key',
          max_context_limit: 400_000,
        },
      ],
    }),
    'utf8',
  )
  mkdirSync(join(paths.homeDir, '.codex'), { recursive: true })
  writeFileSync(
    paths.codexConfigPath,
    [
      '# >>> codex-shim managed >>>',
      'model = "larp-custom-openai-daybreak-red"',
      'model_provider = "codex_shim"',
      '[model_providers.codex_shim]',
      'base_url = "http://127.0.0.1:8765/v1"',
      '# <<< codex-shim managed <<<',
      '',
      '[model_providers.larp]',
      'base_url = "http://127.0.0.1:47899/v1"',
      '',
    ].join('\n'),
    'utf8',
  )

  const res = await installAgentBridge('codex', paths, {
    version: '0.1.10',
    codexInstalledOverride: true,
    skipExternalTools: true,
    antigravityModels: [
      { id: 'gemini-helium', name: 'Gemini Helium', contextWindow: 1_048_576, maxOutputTokens: 65_536, input: ['text', 'image'] },
    ],
    kiroModels: [
      { id: 'claude-sonnet-5.6', name: 'Claude Sonnet 5.6', contextWindow: 1_000_000, input: ['text', 'image'] },
    ],
  })

  assert.equal(res.codex?.skipped, false)
  assert.equal(res.codex?.addedModels, 2)
  assert.equal(res.codex?.preservedModels, 1)
  assert.equal(inspectHostConfigs(paths).codexConfig.installed, true)

  const models = JSON.parse(readFileSync(paths.codexShimModelsPath, 'utf8')) as { models: { slug: string }[] }
  assert.deepEqual(
    models.models.map((m) => m.slug),
    ['larp-custom-openai-daybreak-red', 'agy-acp-gemini-helium', 'kiro-acp-claude-sonnet-5-6'],
  )

  const toml = readFileSync(paths.codexConfigPath, 'utf8')
  assert.match(toml, /model = "larp-custom-openai-daybreak-red"/)
  assert.match(toml, /\[model_providers\.codex_shim\]/)
  assert.match(toml, /\[model_providers\.larp\]/)
  assert.match(toml, /\[mcp_servers\.agent-bridge\]/)

  // Uninstall cleans ONLY Agent Bridge entries and keeps larp & codex_shim intact.
  const un = await uninstallAgentBridge('codex', paths)
  assert.equal(un.codex?.removedMcp, true)
  assert.equal(un.codex?.removedModels, 2)
  assert.equal(inspectHostConfigs(paths).codexConfig.installed, false)
  const modelsAfter = JSON.parse(readFileSync(paths.codexShimModelsPath, 'utf8')) as { models: { slug: string }[] }
  assert.deepEqual(
    modelsAfter.models.map((m) => m.slug),
    ['larp-custom-openai-daybreak-red'],
  )
  const tomlAfter = readFileSync(paths.codexConfigPath, 'utf8')
  assert.match(tomlAfter, /model = "larp-custom-openai-daybreak-red"/)
  assert.match(tomlAfter, /\[model_providers\.larp\]/)
  assert.equal(tomlAfter.includes('[mcp_servers.agent-bridge]'), false)
})

test('installs Claude Code auto-discovered skills-dir plugin without touching ~/.claude/settings.json and preserves existing marketplace installs', async (context) => {
  const { paths } = makeSandbox(context)
  const claudeSettingsPath = join(paths.homeDir, '.claude', 'settings.json')
  mkdirSync(join(paths.homeDir, '.claude'), { recursive: true })
  const originalSettings = JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:47823' } }, null, 2)
  writeFileSync(claudeSettingsPath, originalSettings, 'utf8')

  // 1. Fresh Claude Code user -> installs into ~/.claude/skills/agent-bridge/ without editing settings.json.
  const installed = await installAgentBridge('claude', paths, {
    version: '0.1.10',
    claudeInstalledOverride: true,
  })
  assert.equal(installed.claude?.skipped, false)
  assert.equal(installed.claude?.mode, 'skills-dir')
  assert.equal(existsSync(join(paths.claudeSkillsPluginDir, '.claude-plugin', 'plugin.json')), true)
  assert.equal(existsSync(join(paths.claudeSkillsPluginDir, 'hooks', 'register.ts')), true)
  assert.equal(existsSync(join(paths.claudeSkillsPluginDir, 'claude', 'main.ts')), true)
  assert.equal(readFileSync(claudeSettingsPath, 'utf8'), originalSettings)
  assert.equal(inspectHostConfigs(paths).claudeConfig.installed, true)
  assert.equal(inspectHostConfigs(paths).claudeConfig.installMode, 'skills-dir')

  // Uninstalling removes ONLY ~/.claude/skills/agent-bridge/ and keeps settings.json intact.
  const un = await uninstallAgentBridge('claude', paths)
  assert.equal(un.claude?.removed, true)
  assert.equal(existsSync(paths.claudeSkillsPluginDir), false)
  assert.equal(readFileSync(claudeSettingsPath, 'utf8'), originalSettings)

  // 2. Existing marketplace install -> preserved without duplicating into ~/.claude/skills/agent-bridge/.
  mkdirSync(join(paths.homeDir, '.claude', 'plugins'), { recursive: true })
  writeFileSync(
    paths.claudeInstalledPluginsPath,
    JSON.stringify({
      plugins: { 'agent-bridge@agent-bridge': [{ scope: 'user', installPath: '/repo/agent-bridge' }] },
    }),
    'utf8',
  )
  const existing = await installAgentBridge('claude', paths, {
    version: '0.1.10',
    claudeInstalledOverride: true,
  })
  assert.equal(existing.claude?.skipped, false)
  assert.equal(existing.claude?.mode, 'marketplace')
  assert.equal(existsSync(paths.claudeSkillsPluginDir), false)
  assert.equal(readFileSync(claudeSettingsPath, 'utf8'), originalSettings)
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

test('bundled dist/cli.mjs runs --codex-bridge status and --install pi cleanly without premature exit', (context) => {
  if (!existsSync(DIST_CLI)) return
  const { home } = makeSandbox(context)
  const sandboxEnv: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    AGENT_BRIDGE_HOME: join(home, '.agent-bridge'),
    PI_CODING_AGENT_DIR: join(home, '.pi', 'agent'),
  }

  const statusOut = execFileSync(process.execPath, [DIST_CLI, '--codex-bridge', 'status'], {
    encoding: 'utf8',
    env: sandboxEnv,
  })
  assert.match(statusOut, /Agent Bridge Codex ACP server:/)

  const installOut = execFileSync(process.execPath, [DIST_CLI, '--install', 'pi'], {
    encoding: 'utf8',
    env: sandboxEnv,
  })
  assert.match(installOut, /Installed Agent Bridge v\d+\.\d+\.\d+ \(pi\)/)
  assert.equal(existsSync(join(home, '.pi', 'agent', 'settings.json')), true)
  assert.equal(existsSync(join(home, '.agent-bridge', 'runtime', 'codex', 'ensure.ts')), true)
})
