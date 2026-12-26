import { render } from 'ink'
import { ensureCodexDaemons } from '../../codex/ensure.ts'
import { startCodexAcpBridgeServer, DEFAULT_CODEX_BRIDGE_HOST, DEFAULT_CODEX_BRIDGE_PORT } from '../../codex/server.ts'
import { createCliBridge, fetchAuthStatus } from './auth.ts'
import { App } from './App.tsx'
import {
  checkCodexBridgeHealth,
  CODEX_SHIM_REPO_URL,
  inspectEnvironment,
  installAgentBridge,
  resolveInstallerPaths,
  startCodexBridgeDaemon,
  stopCodexBridgeDaemon,
  uninstallAgentBridge,
  updateInstalledAgentBridge,
  type InstallTarget,
} from './installer.ts'

declare const __AGENT_BRIDGE_CLI_VERSION__: string | undefined

const VERSION = typeof __AGENT_BRIDGE_CLI_VERSION__ === 'string' ? __AGENT_BRIDGE_CLI_VERSION__ : '0.1.10'

function printHelp(): void {
  process.stdout.write(
    [
      `agent-bridge v${VERSION} — Unified Installer CLI for Antigravity, Kiro, Claude Code & Codex`,
      '',
      'Usage:',
      '  agent-bridge                                Launch interactive Ink TUI installer',
      '  agent-bridge --install [target]             Install for all | opencode | pi | claude | codex (default: all)',
      '  agent-bridge --update [--force]             Detect installed host(s) & update only if newer',
      '  agent-bridge --uninstall [target]           Remove from all | opencode | pi | claude | codex (default: all)',
      '  agent-bridge --codex-bridge [start|stop|status|ensure|serve]',
      '                                              Manage local ACP bridge (127.0.0.1:18765) & codex-shim (8765)',
      '  agent-bridge --status [--json]              Print detected OpenCode, Pi, Claude Code, Codex, agy & kiro status',
      '  agent-bridge --version                      Show CLI version',
      '  agent-bridge --help                         Show this help',
      '',
      'Notes:',
      '  • Installs ONLY Agent Bridge across OpenCode, Pi, Claude Code & Codex.',
      '  • Claude Code setup auto-detects `claude` CLI: skipped if absent; installs auto-discovered skills-dir plugin (never edits ~/.claude/settings.json).',
      '  • Codex setup auto-detects `codex` CLI: skipped if absent; uses codex-shim (' + CODEX_SHIM_REPO_URL + ') while preserving larp/BYOK configs.',
      '  • Antigravity uses an isolated profile (~/.agent-bridge/antigravity) separate from your main agy CLI.',
      '  • Kiro, Claude Code, and Codex reuse your existing CLI logins & local proxy / codex-shim configs.',
      '',
    ].join('\n'),
  )
}

function parseTarget(raw: string | undefined): InstallTarget {
  if (!raw || raw.startsWith('-')) return 'all'
  if (raw === 'all' || raw === 'opencode' || raw === 'pi' || raw === 'claude' || raw === 'codex') return raw
  throw new Error(`Invalid target "${raw}". Expected one of: all, opencode, pi, claude, codex.`)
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

  const bridgeIdx = args.indexOf('--codex-bridge')
  if (bridgeIdx >= 0) {
    const sub = args[bridgeIdx + 1] && !args[bridgeIdx + 1]!.startsWith('-') ? args[bridgeIdx + 1] : 'status'
    if (sub === 'serve') {
      const bridge = createCliBridge(paths.antigravityProfileDir)
      const running = await startCodexAcpBridgeServer(bridge, {
        host: DEFAULT_CODEX_BRIDGE_HOST,
        port: DEFAULT_CODEX_BRIDGE_PORT,
      })
      process.stdout.write(`Agent Bridge Codex ACP server listening on ${running.baseUrl}\n`)
      await new Promise<void>((resolveStop) => {
        const stop = () => {
          void running.close().finally(resolveStop)
        }
        process.once('SIGINT', stop)
        process.once('SIGTERM', stop)
      })
      return
    }
    if (sub === 'ensure') {
      const { bridgeOk, shimOk } = await ensureCodexDaemons(paths.runtimeDir)
      process.stdout.write(
        `codex-shim (127.0.0.1:8765): ${shimOk ? 'running' : 'stopped'}\n` +
          `agent-bridge (http://${DEFAULT_CODEX_BRIDGE_HOST}:${DEFAULT_CODEX_BRIDGE_PORT}/v1): ${bridgeOk ? 'running' : 'stopped'}\n`,
      )
      return
    }
    if (sub === 'start') {
      const ok = await startCodexBridgeDaemon(paths.runtimeDir, paths.codexBridgePidPath)
      process.stdout.write(
        ok
          ? `Agent Bridge Codex ACP server running on http://${DEFAULT_CODEX_BRIDGE_HOST}:${DEFAULT_CODEX_BRIDGE_PORT}/v1\n`
          : 'Could not start Codex ACP bridge daemon. Ensure runtime is installed (`agent-bridge --install`).\n',
      )
      return
    }
    if (sub === 'stop') {
      const stopped = stopCodexBridgeDaemon(paths.codexBridgePidPath)
      process.stdout.write(stopped ? 'Stopped Agent Bridge Codex ACP server.\n' : 'Agent Bridge Codex ACP server was not running.\n')
      return
    }
    const healthy = await checkCodexBridgeHealth()
    process.stdout.write(
      healthy
        ? `Agent Bridge Codex ACP server: running (http://${DEFAULT_CODEX_BRIDGE_HOST}:${DEFAULT_CODEX_BRIDGE_PORT}/v1)\n`
        : 'Agent Bridge Codex ACP server: stopped (start with `agent-bridge --codex-bridge start`)\n',
    )
    return
  }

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
            `  Runtime dir:   ${env.runtimeDir} (${env.runtimeInstalled ? `present${env.runtimeVersion ? ` · v${env.runtimeVersion}` : ''}` : 'not installed'})`,
            `  OpenCode:      ${env.opencodeConfig.installed ? 'configured' : 'not configured'} (${env.opencodeConfig.configPath})`,
            `  Pi:            ${env.piConfig.installed ? 'configured' : 'not configured'} (${env.piConfig.configPath})`,
            `  Claude host:   ${!env.claudeBin.installed ? 'claude CLI not installed (skipped)' : env.claudeConfig.installed ? `configured (${env.claudeConfig.installMode ?? 'plugin'} · ${env.claudeConfig.registeredPath ?? env.claudeConfig.configPath})` : `claude CLI v${env.claudeBin.version ?? '?'} detected · not configured`}`,
            `  Codex host:    ${!env.codexBin.installed ? 'codex CLI not installed (skipped)' : env.codexConfig.installed ? `configured via codex-shim (${env.codexBridgeRunning ? 'ACP bridge running' : 'ACP bridge stopped'})` : `codex CLI v${env.codexBin.version ?? '?'} detected · not configured`}`,
            `  Antigravity:   ${!auth.antigravity.installed ? 'not installed' : auth.antigravity.signedIn ? `signed in (${auth.antigravity.account ? `${auth.antigravity.account} · ` : ''}isolated · ${auth.antigravity.models?.length ?? 0} models)` : 'signed out (isolated)'}`,
            `  Kiro:          ${!auth.kiro.installed ? 'not installed' : auth.kiro.signedIn ? `signed in (${auth.kiro.account ?? 'kiro-cli'} · ${auth.kiro.models?.length ?? 0} models)` : 'signed out'}`,
            `  Claude Code:   ${!auth.claude.installed ? 'not installed' : auth.claude.signedIn ? `signed in (${auth.claude.account ?? 'claude'} · ${auth.claude.models?.length ?? 0} models)` : 'signed out'}`,
            `  Codex (CLI):   ${!auth.codex.installed ? 'not installed' : auth.codex.signedIn ? `ready (${auth.codex.account ?? 'codex'} · ${auth.codex.models?.length ?? 0} models)` : 'signed out'}`,
            '',
          ].join('\n'),
        )
      }
    } finally {
      await bridge.closeAll()
    }
    return
  }

  if (args.includes('--update')) {
    const force = args.includes('--force')
    const outcome = await updateInstalledAgentBridge(VERSION, paths, { force })
    if (outcome.status === 'not-installed') {
      process.stdout.write(
        'Agent Bridge is not yet configured in OpenCode, Pi, Claude Code, or Codex. Run `agent-bridge` or `agent-bridge --install`.\n',
      )
      return
    }
    if (outcome.status === 'up-to-date') {
      process.stdout.write(
        `Agent Bridge v${outcome.currentVersion} is already up to date for ${outcome.targets.join(' & ')}.\n`,
      )
      return
    }
    process.stdout.write(
      `Updated Agent Bridge (${outcome.targets.join(' & ')}): ${outcome.previousVersion ? `v${outcome.previousVersion} -> ` : ''}v${outcome.currentVersion}\n`,
    )
    if (outcome.result?.opencode) {
      process.stdout.write(
        `  OpenCode: ${outcome.result.opencode.configPath}${outcome.result.opencode.reloaded ? ' (reloaded)' : ''}\n`,
      )
    }
    if (outcome.result?.pi) {
      process.stdout.write(`  Pi:       ${outcome.result.pi.configPath}\n`)
    }
    if (outcome.result?.claude) {
      if (outcome.result.claude.skipped) {
        process.stdout.write(`  Claude:   skipped (${outcome.result.claude.reason})\n`)
      } else {
        process.stdout.write(`  Claude:   ${outcome.result.claude.pluginDir} (${outcome.result.claude.mode})\n`)
      }
    }
    if (outcome.result?.codex) {
      if (outcome.result.codex.skipped) {
        process.stdout.write(`  Codex:    skipped (${outcome.result.codex.reason})\n`)
      } else {
        process.stdout.write(
          `  Codex:    ${outcome.result.codex.modelsJsonPath} (${outcome.result.codex.addedModels ?? 0} ACP models merged, ${outcome.result.codex.preservedModels ?? 0} existing preserved)\n`,
        )
      }
    }
    for (const warning of outcome.result?.warnings ?? []) {
      process.stdout.write(`  Note:     ${warning}\n`)
    }
    return
  }

  const installIdx = args.indexOf('--install')
  if (installIdx >= 0) {
    const target = parseTarget(args[installIdx + 1])
    const res = await installAgentBridge(target, paths, { version: VERSION })
    process.stdout.write(`Installed Agent Bridge v${VERSION} (${target}) into ${res.runtimeDir}\n`)
    if (res.opencode) process.stdout.write(`  OpenCode: ${res.opencode.configPath}\n`)
    if (res.pi) process.stdout.write(`  Pi:       ${res.pi.configPath}\n`)
    if (res.claude) {
      if (res.claude.skipped) {
        process.stdout.write(`  Claude:   skipped (${res.claude.reason})\n`)
      } else {
        process.stdout.write(`  Claude:   ${res.claude.pluginDir} (${res.claude.mode}; ~/.claude/settings.json untouched)\n`)
      }
    }
    if (res.codex) {
      if (res.codex.skipped) {
        process.stdout.write(`  Codex:    skipped (${res.codex.reason})\n`)
      } else {
        process.stdout.write(
          `  Codex:    ${res.codex.modelsJsonPath} (${res.codex.addedModels ?? 0} ACP models merged, ${res.codex.preservedModels ?? 0} existing preserved${res.codex.shimGenerated ? ', catalog updated' : ''}${res.codex.bridgeStarted ? ', ACP bridge running' : ''})\n`,
        )
      }
    }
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
    if (res.claude?.removed) process.stdout.write(`  Removed Claude plugin:  ${res.claude.pluginDir}\n`)
    else if (res.claude?.marketplaceManaged) {
      process.stdout.write('  Claude marketplace plugin untouched (run `claude plugin uninstall agent-bridge@agent-bridge` if desired)\n')
    }
    if (res.codex && (res.codex.removedMcp || res.codex.removedModels > 0)) {
      process.stdout.write(
        `  Removed Codex entries:  ${res.codex.removedModels} codex-shim models${res.codex.removedMcp ? ' + MCP block' : ''}\n`,
      )
    }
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
