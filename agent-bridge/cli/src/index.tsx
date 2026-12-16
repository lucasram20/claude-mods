import { render } from 'ink'
import { createCliBridge, fetchAuthStatus } from './auth.ts'
import { App } from './App.tsx'
import {
  inspectEnvironment,
  installAgentBridge,
  resolveInstallerPaths,
  uninstallAgentBridge,
  type InstallTarget,
} from './installer.ts'

declare const __AGENT_BRIDGE_CLI_VERSION__: string | undefined

const VERSION = typeof __AGENT_BRIDGE_CLI_VERSION__ === 'string' ? __AGENT_BRIDGE_CLI_VERSION__ : '0.1.0'

function printHelp(): void {
  process.stdout.write(
    [
      `agent-bridge v${VERSION} — Installer CLI for Antigravity & Kiro ACP (OpenCode + Pi)`,
      '',
      'Usage:',
      '  agent-bridge                        Launch interactive Ink TUI installer',
      '  agent-bridge --install [target]     Install for all | opencode | pi (default: all)',
      '  agent-bridge --uninstall [target]   Remove from all | opencode | pi (default: all)',
      '  agent-bridge --status [--json]      Print detected OpenCode, Pi, agy & kiro status',
      '  agent-bridge --version              Show CLI version',
      '  agent-bridge --help                 Show this help',
      '',
      'Notes:',
      '  • Installs ONLY Agent Bridge (agy-acp & kiro-acp) for OpenCode and Pi.',
      '  • Antigravity uses an isolated profile (~/.agent-bridge/antigravity) separate from your main agy CLI.',
      '  • Kiro uses your already-installed kiro-cli account.',
      '',
    ].join('\n'),
  )
}

function parseTarget(raw: string | undefined): InstallTarget {
  if (!raw || raw.startsWith('-')) return 'all'
  if (raw === 'all' || raw === 'opencode' || raw === 'pi') return raw
  throw new Error(`Invalid target "${raw}". Expected one of: all, opencode, pi.`)
}

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  if (args.includes('--help') || args.includes('-h')) {
    printHelp()
    return
  }
  if (args.includes('--version') || args.includes('-v')) {
    process.stdout.write(`${VERSION}\n`)
    return
  }

  const paths = resolveInstallerPaths()

  if (args.includes('--status')) {
    const json = args.includes('--json')
    const bridge = createCliBridge(paths.antigravityProfileDir)
    try {
      const [env, auth] = await Promise.all([inspectEnvironment(paths), fetchAuthStatus(bridge)])
      if (json) {
        process.stdout.write(`${JSON.stringify({ version: VERSION, env, auth }, null, 2)}\n`)
      } else {
        process.stdout.write(
          [
            `Agent Bridge v${VERSION}`,
            `  Runtime dir:  ${env.runtimeDir} (${env.runtimeInstalled ? 'present' : 'not installed'})`,
            `  OpenCode:     ${env.opencodeConfig.installed ? 'configured' : 'not configured'} (${env.opencodeConfig.configPath})`,
            `  Pi:           ${env.piConfig.installed ? 'configured' : 'not configured'} (${env.piConfig.configPath})`,
            `  Antigravity:  ${!auth.antigravity.installed ? 'not installed' : auth.antigravity.signedIn ? `signed in (isolated · ${auth.antigravity.models?.length ?? 0} models)` : 'signed out (isolated)'}`,
            `  Kiro:         ${!auth.kiro.installed ? 'not installed' : auth.kiro.signedIn ? `signed in (${auth.kiro.account ?? 'kiro-cli'} · ${auth.kiro.models?.length ?? 0} models)` : 'signed out'}`,
            '',
          ].join('\n'),
        )
      }
    } finally {
      await bridge.closeAll()
    }
    return
  }

  const installIdx = args.indexOf('--install')
  if (installIdx >= 0) {
    const target = parseTarget(args[installIdx + 1])
    const res = await installAgentBridge(target, paths)
    process.stdout.write(`Installed Agent Bridge (${target}) into ${res.runtimeDir}\n`)
    if (res.opencode) process.stdout.write(`  OpenCode: ${res.opencode.configPath}\n`)
    if (res.pi) process.stdout.write(`  Pi:       ${res.pi.configPath}\n`)
    for (const warning of res.warnings) process.stdout.write(`  Note:     ${warning}\n`)
    return
  }

  const uninstallIdx = args.indexOf('--uninstall')
  if (uninstallIdx >= 0) {
    const target = parseTarget(args[uninstallIdx + 1])
    const res = await uninstallAgentBridge(target, paths, { removeRuntime: target === 'all' })
    process.stdout.write(`Uninstalled Agent Bridge (${target}).\n`)
    if (res.opencode?.removed) process.stdout.write(`  Removed OpenCode entry: ${res.opencode.configPath}\n`)
    if (res.pi?.removed) process.stdout.write(`  Removed Pi entry:       ${res.pi.configPath}\n`)
    if (res.runtimeRemoved) process.stdout.write(`  Removed runtime dir:    ${paths.runtimeDir}\n`)
    return
  }

  if (!process.stdin.isTTY) {
    printHelp()
    return
  }

  const instance = render(<App version={VERSION} />)
  await instance.waitUntilExit()
}

main().catch((error: unknown) => {
  process.stderr.write(`agent-bridge error: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exit(1)
})
