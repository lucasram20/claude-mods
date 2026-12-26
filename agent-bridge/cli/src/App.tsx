import { useCallback, useEffect, useState } from 'react'
import { Box, Text, useApp, useInput } from 'ink'
import type { AgentBridge } from '../../core/bridge.ts'
import type { ClaudeLoginFlow } from '../../core/providers/claude.ts'
import type { CodexLoginFlow } from '../../core/providers/codex.ts'
import type { KiroLoginFlow } from '../../core/providers/kiro.ts'
import type { ProviderStatus } from '../../core/types.ts'
import { createCliBridge, openAuthUrl } from './auth.ts'
import { SelectMenu, type SelectOption } from './components/SelectMenu.tsx'
import { TextPrompt } from './components/TextPrompt.tsx'
import {
  compareSemver,
  fetchLatestReleaseVersion,
  inspectEnvironment,
  inspectHostConfigs,
  installAgentBridge,
  readVersionStamp,
  resolveInstallerPaths,
  uninstallAgentBridge,
  updateInstalledAgentBridge,
  type EnvironmentReport,
  type InstallTarget,
  type ReleaseCheckResult,
} from './installer.ts'

type Screen =
  | { id: 'scanning' }
  | { id: 'working'; label: string }
  | { id: 'menu' }
  | { id: 'install-select' }
  | { id: 'uninstall-select' }
  | { id: 'disconnect-select' }
  | { id: 'agy-paste'; url: string; profileDir: string }
  | { id: 'kiro-wait'; flow: KiroLoginFlow }
  | { id: 'claude-wait'; flow: ClaudeLoginFlow }
  | { id: 'codex-wait'; flow: CodexLoginFlow }
  | { id: 'result'; title: string; tone: 'success' | 'error' | 'info'; lines: string[] }

type CheckStepState = 'loading' | 'done' | 'warn'

interface ScanSteps {
  hosts: { state: CheckStepState; detail: string }
  release: { state: CheckStepState; detail: string }
  agy: { state: CheckStepState; detail: string }
  kiro: { state: CheckStepState; detail: string }
  claude: { state: CheckStepState; detail: string }
  codex: { state: CheckStepState; detail: string }
}

const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']

function useSpinnerFrame(active: boolean): string {
  const [frame, setFrame] = useState(0)
  useEffect(() => {
    if (!active) return
    const timer = setInterval(() => setFrame((n) => (n + 1) % SPINNER_FRAMES.length), 80)
    return () => clearInterval(timer)
  }, [active])
  return SPINNER_FRAMES[frame] ?? '⠋'
}

function Spinner({ label }: { label: string }) {
  const icon = useSpinnerFrame(true)
  return (
    <Text color="cyan">
      {icon} {label}
    </Text>
  )
}

function StepLoaderRow({
  label,
  state,
  detail,
  spinner,
}: {
  label: string
  state: CheckStepState
  detail: string
  spinner: string
}) {
  const icon = state === 'loading' ? spinner : state === 'done' ? '✓' : '!'
  const color = state === 'loading' ? 'cyan' : state === 'done' ? 'green' : 'yellow'
  return (
    <Box flexDirection="row">
      <Text color={color}>{icon} </Text>
      <Box width={22}>
        <Text bold>{label}</Text>
      </Box>
      <Text color={state === 'loading' ? 'gray' : 'white'}>{detail}</Text>
    </Box>
  )
}

function StatusRow({ label, ok, detail }: { label: string; ok: boolean; detail: string }) {
  return (
    <Box flexDirection="row">
      <Box width={22}>
        <Text bold>{label}</Text>
      </Box>
      <Text color={ok ? 'green' : 'yellow'}>{ok ? '●' : '○'} </Text>
      <Text color={ok ? 'white' : 'gray'}>{detail}</Text>
    </Box>
  )
}

export interface AppProps {
  version: string
}

export function App({ version }: AppProps) {
  const { exit } = useApp()
  const [paths] = useState(() => resolveInstallerPaths())
  const [bridge] = useState<AgentBridge>(() => createCliBridge(paths.antigravityProfileDir))
  const [env, setEnv] = useState<EnvironmentReport | undefined>()
  const [release, setRelease] = useState<ReleaseCheckResult | undefined>()
  const [agyStatus, setAgyStatus] = useState<ProviderStatus | undefined>()
  const [kiroStatus, setKiroStatus] = useState<ProviderStatus | undefined>()
  const [claudeStatus, setClaudeStatus] = useState<ProviderStatus | undefined>()
  const [codexStatus, setCodexStatus] = useState<ProviderStatus | undefined>()
  const [screen, setScreen] = useState<Screen>({ id: 'scanning' })
  const [steps, setSteps] = useState<ScanSteps>(() => {
    // Immediate synchronous config scan so frame 1 already shows detected host state.
    const configs = inspectHostConfigs(paths)
    const stamped = readVersionStamp(paths.runtimeDir)?.version ?? readVersionStamp(paths.bridgeHome)?.version
    const hostList = [
      ...(configs.opencodeConfig.installed ? ['OpenCode'] : []),
      ...(configs.piConfig.installed ? ['Pi'] : []),
      ...(configs.claudeConfig.installed ? ['Claude Code'] : []),
      ...(configs.codexConfig.installed ? ['Codex'] : []),
    ]
    return {
      hosts: {
        state: 'loading',
        detail:
          hostList.length > 0
            ? `Detected ${hostList.join(', ')}${stamped ? ` (v${stamped})` : ''} — checking CLI binaries...`
            : 'Checking OpenCode, Pi, Claude Code & Codex CLIs...',
      },
      release: { state: 'loading', detail: 'Checking latest GitHub release...' },
      agy: { state: 'loading', detail: 'Checking isolated Antigravity CLI profile...' },
      kiro: { state: 'loading', detail: 'Checking installed Kiro CLI account...' },
      claude: { state: 'loading', detail: 'Checking installed Claude Code account...' },
      codex: { state: 'loading', detail: 'Checking installed Codex CLI & codex-shim...' },
    }
  })

  const scanSpinner = useSpinnerFrame(screen.id === 'scanning')

  const refreshAll = useCallback(async () => {
    setScreen({ id: 'scanning' })
    setSteps({
      hosts: { state: 'loading', detail: 'Checking OpenCode, Pi & Codex configs and CLIs...' },
      release: { state: 'loading', detail: 'Checking latest GitHub release...' },
      agy: { state: 'loading', detail: 'Checking isolated Antigravity CLI profile...' },
      kiro: { state: 'loading', detail: 'Checking installed Kiro CLI account...' },
      claude: { state: 'loading', detail: 'Checking installed Claude Code account...' },
      codex: { state: 'loading', detail: 'Checking installed Codex CLI & codex-shim...' },
    })

    const envPromise = inspectEnvironment(paths).then((nextEnv) => {
      setEnv(nextEnv)
      const installedHosts = [
        ...(nextEnv.opencodeConfig.installed ? ['OpenCode'] : []),
        ...(nextEnv.piConfig.installed ? ['Pi'] : []),
        ...(nextEnv.claudeConfig.installed ? ['Claude Code'] : []),
        ...(nextEnv.codexConfig.installed ? ['Codex'] : []),
      ]
      setSteps((prev) => ({
        ...prev,
        hosts: {
          state: 'done',
          detail:
            installedHosts.length > 0
              ? `Installed in ${installedHosts.join(', ')}${nextEnv.runtimeVersion ? ` (v${nextEnv.runtimeVersion})` : ''}`
              : 'Not yet configured in OpenCode, Pi, Claude Code, or Codex',
        },
      }))
      return nextEnv
    })

    const releasePromise = fetchLatestReleaseVersion().then((nextRelease) => {
      setRelease(nextRelease)
      setSteps((prev) => ({
        ...prev,
        release: nextRelease.latestVersion
          ? {
              state: 'done',
              detail:
                compareSemver(nextRelease.latestVersion, version) > 0
                  ? `Update available: v${version} -> v${nextRelease.latestVersion}`
                  : `Latest release: v${nextRelease.latestVersion}`,
            }
          : { state: 'warn', detail: 'Offline / skipped release check' },
      }))
      return nextRelease
    })

    const agyPromise = bridge.antigravity.status().then((status) => {
      setAgyStatus(status)
      setSteps((prev) => ({
        ...prev,
        agy: {
          state: status.installed ? 'done' : 'warn',
          detail: !status.installed
            ? 'Not installed'
            : status.signedIn
              ? `Signed in (isolated) · ${status.models?.length ?? 0} models`
              : 'Installed · signed out (isolated)',
        },
      }))
      return status
    })

    const kiroPromise = bridge.kiro.status().then((status) => {
      setKiroStatus(status)
      setSteps((prev) => ({
        ...prev,
        kiro: {
          state: status.installed ? 'done' : 'warn',
          detail: !status.installed
            ? 'Not installed'
            : status.signedIn
              ? `Signed in (${status.account ?? 'kiro-cli'}) · ${status.models?.length ?? 0} models`
              : 'Installed · signed out',
        },
      }))
      return status
    })

    const claudePromise = bridge.claude.status().then((status) => {
      setClaudeStatus(status)
      setSteps((prev) => ({
        ...prev,
        claude: {
          state: status.installed ? 'done' : 'warn',
          detail: !status.installed
            ? 'Not installed'
            : status.signedIn
              ? `Signed in (${status.account ?? 'claude'}) · ${status.models?.length ?? 0} models`
              : 'Installed · signed out',
        },
      }))
      return status
    })

    const codexPromise = bridge.codex.status().then((status) => {
      setCodexStatus(status)
      setSteps((prev) => ({
        ...prev,
        codex: {
          state: status.installed ? 'done' : 'warn',
          detail: !status.installed
            ? 'Not installed (Codex setup skipped automatically)'
            : status.signedIn
              ? `Ready (${status.account ?? 'codex'}) · ${status.models?.length ?? 0} models`
              : 'Installed · signed out',
        },
      }))
      return status
    })

    await Promise.all([envPromise, releasePromise, agyPromise, kiroPromise, claudePromise, codexPromise])
    setScreen({ id: 'menu' })
  }, [bridge, paths, version])

  useEffect(() => {
    void refreshAll()
    return () => {
      void bridge.closeAll()
    }
  }, [bridge, refreshAll])

  useInput(
    (input, key) => {
      if (screen.id === 'result' && (key.return || key.escape || input === ' ')) {
        void refreshAll()
      }
      if ((screen.id === 'menu' || screen.id === 'scanning') && (input === 'q' || (key.ctrl && input === 'c'))) {
        void bridge.closeAll().finally(() => exit())
      }
    },
    { isActive: screen.id === 'result' || screen.id === 'menu' || screen.id === 'scanning' },
  )

  const handleInstall = async (target: InstallTarget) => {
    setScreen({ id: 'working', label: `Installing Agent Bridge v${version} for ${target}...` })
    try {
      const res = await installAgentBridge(target, paths, { version })
      const lines: string[] = [
        `Runtime v${version} synced to: ${res.runtimeDir}`,
        ...(res.opencode
          ? [
              `OpenCode plugin configured: ${res.opencode.configPath}`,
              `  Plugin dir: ${res.opencode.pluginPath}${res.opencode.reloaded ? ' (reloaded)' : ''}`,
              ...(res.opencode.backupPath ? [`  Backup: ${res.opencode.backupPath}`] : []),
            ]
          : []),
        ...(res.pi
          ? [
              `Pi package configured: ${res.pi.configPath}`,
              `  Package dir: ${res.pi.packagePath}`,
              ...(res.pi.backupPath ? [`  Backup: ${res.pi.backupPath}`] : []),
            ]
          : []),
        ...(res.claude
          ? res.claude.skipped
            ? [`Claude Code skipped: ${res.claude.reason}`]
            : [
                `Claude Code plugin configured (${res.claude.mode}): ${res.claude.pluginDir}`,
                '  ~/.claude/settings.json untouched (local proxy & env preserved)',
              ]
          : []),
        ...(res.codex
          ? res.codex.skipped
            ? [`Codex skipped: ${res.codex.reason}`]
            : [
                `Codex (codex-shim) configured: ${res.codex.modelsJsonPath}`,
                `  Merged ${res.codex.addedModels ?? 0} Antigravity/Kiro ACP models (preserved ${res.codex.preservedModels ?? 0} existing)`,
                `  MCP block: ${res.codex.configPath}`,
                ...(res.codex.backupPath ? [`  Backup: ${res.codex.backupPath}`] : []),
              ]
          : []),
        ...res.warnings.map((w) => `Note: ${w}`),
        '',
        'Next steps:',
        '  • In OpenCode: run /agy-login, /kiro-login, /claude-login, or /codex-login, then pick models in /models',
        '  • In Pi: run /agy-login, /kiro-login, /claude-login, or /codex-login, pick models in /model, and Shift+Tab for effort',
        '  • In Codex: select Antigravity / Kiro ACP models via codex-shim (requires `codex-shim start` + `agent-bridge --codex-bridge start`)',
        '  • In Claude Code: restart Claude Code to auto-load `agent-bridge@skills-dir` (zero-token `/agy-login`, `/kiro-login`, `/codex-login`; ~/.claude/settings.json untouched)',
        '  • Disconnect anytime via /agy-logout, /kiro-logout, /claude-logout, /codex-logout, or this installer CLI',
      ]
      setScreen({ id: 'result', title: `Agent Bridge v${version} Ready`, tone: 'success', lines })
    } catch (error) {
      setScreen({
        id: 'result',
        title: 'Install Failed',
        tone: 'error',
        lines: [(error as Error).message],
      })
    }
  }

  const handleSmartUpdate = async () => {
    setScreen({ id: 'working', label: 'Checking installed OpenCode & Pi plugins...' })
    try {
      const outcome = await updateInstalledAgentBridge(version, paths)
      if (outcome.status === 'not-installed') {
        setScreen({ id: 'install-select' })
        return
      }
      if (outcome.status === 'up-to-date') {
        setScreen({
          id: 'result',
          title: 'Already Up to Date',
          tone: 'success',
          lines: [
            `Agent Bridge v${outcome.currentVersion} is already installed for ${outcome.targets.join(' & ')}.`,
            'No changes were needed.',
          ],
        })
        return
      }
      const lines = [
        `Updated Agent Bridge (${outcome.targets.join(' & ')}): ${outcome.previousVersion ? `v${outcome.previousVersion} -> ` : ''}v${outcome.currentVersion}`,
        `Runtime: ${outcome.result?.runtimeDir ?? paths.runtimeDir}`,
        ...(outcome.result?.opencode?.reloaded ? ['OpenCode reloaded automatically.'] : []),
        ...(outcome.result?.warnings ?? []).map((w) => `Note: ${w}`),
      ]
      setScreen({ id: 'result', title: 'Agent Bridge Updated', tone: 'success', lines })
    } catch (error) {
      setScreen({
        id: 'result',
        title: 'Update Failed',
        tone: 'error',
        lines: [(error as Error).message],
      })
    }
  }

  const handleUninstall = async (target: InstallTarget) => {
    setScreen({ id: 'working', label: `Removing Agent Bridge from ${target}...` })
    try {
      const res = await uninstallAgentBridge(target, paths, { removeRuntime: target === 'all' })
      const lines: string[] = []
      if (res.opencode) {
        lines.push(
          res.opencode.removed
            ? `Removed Agent Bridge from OpenCode (${res.opencode.configPath})`
            : `Agent Bridge was not registered in OpenCode (${res.opencode.configPath})`,
        )
      }
      if (res.pi) {
        lines.push(
          res.pi.removed
            ? `Removed Agent Bridge from Pi (${res.pi.configPath})`
            : `Agent Bridge was not registered in Pi (${res.pi.configPath})`,
        )
      }
      if (res.claude) {
        lines.push(
          res.claude.removed
            ? `Removed Claude Code skills-dir plugin (${res.claude.pluginDir})`
            : res.claude.marketplaceManaged
              ? 'Claude Code marketplace plugin left untouched (run `claude plugin uninstall agent-bridge@agent-bridge` if desired)'
              : `Agent Bridge skills-dir plugin was not installed (${res.claude.pluginDir})`,
        )
      }
      if (res.codex) {
        lines.push(
          res.codex.removedMcp || res.codex.removedModels > 0
            ? `Removed Codex entries (${res.codex.removedModels} codex-shim models${res.codex.removedMcp ? ' + MCP block' : ''})`
            : 'Agent Bridge was not registered in Codex / codex-shim',
        )
      }
      if (res.runtimeRemoved) {
        lines.push(`Removed runtime directory: ${paths.runtimeDir}`)
      }
      lines.push('', 'Your main agy, kiro-cli, and claude accounts were not modified.')
      setScreen({ id: 'result', title: 'Agent Bridge Uninstalled', tone: 'info', lines })
    } catch (error) {
      setScreen({
        id: 'result',
        title: 'Uninstall Failed',
        tone: 'error',
        lines: [(error as Error).message],
      })
    }
  }

  const startAgyLogin = async () => {
    setScreen({ id: 'working', label: 'Starting isolated Google Antigravity sign-in...' })
    try {
      const status = await bridge.antigravity.status()
      if (!status.installed) {
        setScreen({
          id: 'result',
          title: 'Antigravity CLI Not Found',
          tone: 'error',
          lines: [status.issue ?? 'Install `agy` from https://antigravity.google/docs/install and try again.'],
        })
        return
      }
      if (status.signedIn) {
        setScreen({
          id: 'result',
          title: 'Already Signed In (Isolated Profile)',
          tone: 'success',
          lines: [
            `Profile: ${status.profileDir ?? paths.antigravityProfileDir}`,
            `Models available: ${status.models?.length ?? 0} (provider: agy-acp)`,
          ],
        })
        return
      }
      const { url } = await bridge.antigravity.loginStart()
      await openAuthUrl(url)
      setScreen({
        id: 'agy-paste',
        url,
        profileDir: status.profileDir ?? paths.antigravityProfileDir,
      })
    } catch (error) {
      setScreen({
        id: 'result',
        title: 'Antigravity Sign-In Failed',
        tone: 'error',
        lines: [(error as Error).message],
      })
    }
  }

  const submitAgyCode = async (code: string) => {
    if (!code) {
      await bridge.antigravity.resetLogin()
      setScreen({ id: 'menu' })
      return
    }
    setScreen({ id: 'working', label: 'Verifying authorization code & probing models...' })
    const res = await bridge.antigravity.loginSubmit(code)
    if (!res.ok) {
      setScreen({
        id: 'result',
        title: 'Antigravity Sign-In Failed',
        tone: 'error',
        lines: [res.error ?? 'Authorization code was rejected.', 'Codes are single-use; start sign-in again to retry.'],
      })
      return
    }
    const status = await bridge.antigravity.status()
    setScreen({
      id: 'result',
      title: 'Antigravity Ready (Isolated Profile)',
      tone: 'success',
      lines: [
        `Signed in inside ${status.profileDir ?? paths.antigravityProfileDir} (main terminal agy untouched).`,
        `Loaded ${status.models?.length ?? 0} models for agy-acp with per-model effort levels.`,
        'You can close the Google OAuth browser tab now.',
      ],
    })
  }

  const startKiroLogin = async () => {
    setScreen({ id: 'working', label: 'Checking installed Kiro CLI account...' })
    try {
      const status = await bridge.kiro.status()
      if (!status.installed) {
        setScreen({
          id: 'result',
          title: 'Kiro CLI Not Found',
          tone: 'error',
          lines: [status.issue ?? 'Install `kiro-cli` from https://kiro.dev/cli and try again.'],
        })
        return
      }
      if (status.signedIn) {
        setScreen({
          id: 'result',
          title: 'Kiro CLI Ready',
          tone: 'success',
          lines: [
            `Account: ${status.account ?? 'signed in'}`,
            `Models available: ${status.models?.length ?? 0} (provider: kiro-acp)`,
          ],
        })
        return
      }
      const flow = await bridge.kiro.loginStart()
      if (flow.url) await openAuthUrl(flow.url)
      setScreen({ id: 'kiro-wait', flow })
      const outcome = await flow.wait
      if (outcome.ok) {
        const refreshed = await bridge.kiro.status()
        setScreen({
          id: 'result',
          title: 'Kiro Ready',
          tone: 'success',
          lines: [
            `Account: ${refreshed.account ?? 'signed in'}`,
            `Loaded ${refreshed.models?.length ?? 0} models for kiro-acp with effort levels.`,
          ],
        })
      } else {
        setScreen({
          id: 'result',
          title: 'Kiro Sign-In Failed',
          tone: 'error',
          lines: [outcome.error ?? 'kiro-cli login did not complete.'],
        })
      }
    } catch (error) {
      setScreen({
        id: 'result',
        title: 'Kiro Sign-In Failed',
        tone: 'error',
        lines: [(error as Error).message],
      })
    }
  }

  const startClaudeLogin = async () => {
    setScreen({ id: 'working', label: 'Checking installed Claude Code account...' })
    try {
      const status = await bridge.claude.status()
      if (!status.installed) {
        setScreen({
          id: 'result',
          title: 'Claude Code Not Found',
          tone: 'error',
          lines: [status.issue ?? 'Install `claude` from https://code.claude.com/docs/en/setup and try again.'],
        })
        return
      }
      if (status.signedIn) {
        setScreen({
          id: 'result',
          title: 'Claude Code Ready',
          tone: 'success',
          lines: [
            `Account: ${status.account ?? 'signed in'}`,
            `Models available: ${status.models?.length ?? 0} (provider: claude-acp)`,
          ],
        })
        return
      }
      const flow = await bridge.claude.loginStart()
      if (flow.url) await openAuthUrl(flow.url)
      setScreen({ id: 'claude-wait', flow })
      const outcome = await flow.wait
      if (outcome.ok) {
        const refreshed = await bridge.claude.status()
        setScreen({
          id: 'result',
          title: 'Claude Code Ready',
          tone: 'success',
          lines: [
            `Account: ${refreshed.account ?? 'signed in'}`,
            `Loaded ${refreshed.models?.length ?? 0} models for claude-acp with effort levels.`,
          ],
        })
      } else {
        setScreen({
          id: 'result',
          title: 'Claude Code Sign-In Failed',
          tone: 'error',
          lines: [outcome.error ?? 'claude auth login did not complete.'],
        })
      }
    } catch (error) {
      setScreen({
        id: 'result',
        title: 'Claude Code Sign-In Failed',
        tone: 'error',
        lines: [(error as Error).message],
      })
    }
  }

  const handleDisconnect = async (which: 'agy' | 'kiro' | 'claude') => {
    setScreen({
      id: 'working',
      label:
        which === 'agy'
          ? 'Disconnecting isolated Antigravity profile...'
          : which === 'kiro'
            ? 'Running `kiro-cli logout`...'
            : 'Running `claude auth logout`...',
    })
    const res =
      which === 'agy'
        ? await bridge.antigravity.logout()
        : which === 'kiro'
          ? await bridge.kiro.logout()
          : await bridge.claude.logout()
    setScreen({
      id: 'result',
      title: res.ok
        ? which === 'agy'
          ? 'Antigravity Disconnected'
          : which === 'kiro'
            ? 'Kiro Disconnected'
            : 'Claude Code Disconnected'
        : 'Disconnect Failed',
      tone: res.ok ? 'info' : 'error',
      lines: res.ok
        ? which === 'agy'
          ? [
              `Cleared isolated token in ${paths.antigravityProfileDir}.`,
              'Your main terminal `agy` CLI account was NOT affected.',
            ]
          : which === 'kiro'
            ? ['Signed out of `kiro-cli` on this machine.']
            : ['Signed out of `claude` on this machine.']
        : [res.error ?? 'Unknown error'],
    })
  }

  const installedAnyHost = Boolean(
    env?.opencodeConfig.installed ||
      env?.piConfig.installed ||
      env?.claudeConfig.installed ||
      env?.codexConfig.installed,
  )
  const runtimeVer = env?.runtimeVersion ?? env?.installedVersion
  const runtimeOutdated = installedAnyHost && (!runtimeVer || compareSemver(runtimeVer, version) < 0)
  const newerReleaseExists = Boolean(release?.latestVersion && compareSemver(release.latestVersion, version) > 0)

  const agySummary = !agyStatus?.installed
    ? 'not installed (https://antigravity.google/docs/install)'
    : agyStatus.signedIn
      ? `signed in (isolated) · ${agyStatus.models?.length ?? 0} models`
      : `installed${agyStatus.version ? ` v${agyStatus.version}` : ''} · signed out (isolated)`

  const kiroSummary = !kiroStatus?.installed
    ? 'not installed (https://kiro.dev/cli)'
    : kiroStatus.signedIn
      ? `signed in (${kiroStatus.account ?? 'kiro-cli'}) · ${kiroStatus.models?.length ?? 0} models`
      : `installed${kiroStatus.version ? ` v${kiroStatus.version}` : ''} · signed out`

  const claudeSummary = !claudeStatus?.installed
    ? 'not installed (https://code.claude.com/docs/en/setup)'
    : claudeStatus.signedIn
      ? `signed in (${claudeStatus.account ?? 'claude'}) · ${claudeStatus.models?.length ?? 0} models`
      : `installed${claudeStatus.version ? ` v${claudeStatus.version}` : ''} · signed out`

  const codexSummary = !codexStatus?.installed
    ? 'not installed (skipped automatically during install)'
    : codexStatus.signedIn
      ? `ready (${codexStatus.account ?? 'codex'}) · ${codexStatus.models?.length ?? 0} models`
      : `installed${codexStatus.version ? ` v${codexStatus.version}` : ''} · signed out`

  const menuOptions: SelectOption[] = [
    ...(runtimeOutdated
      ? [
          {
            label: `Update installed Agent Bridge (${runtimeVer ? `v${runtimeVer} -> ` : ''}v${version})`,
            value: 'update',
            hint: 'Updates already-configured OpenCode/Pi plugin(s) safely',
          },
        ]
      : []),
    {
      label: installedAnyHost
        ? `Install / Reconfigure Agent Bridge (v${version})`
        : `Install Agent Bridge (OpenCode & Pi) — v${version}`,
      value: 'install',
      hint: installedAnyHost ? 'Choose OpenCode, Pi, or both' : 'Configures agy-acp, kiro-acp & claude-acp safely',
    },
    {
      label: 'Sign in to Google Antigravity (Isolated Profile)',
      value: 'agy-login',
      hint: agyStatus?.signedIn ? 'already signed in' : 'isolated from main agy CLI',
    },
    {
      label: 'Check / Sign in to Kiro CLI',
      value: 'kiro-login',
      hint: kiroStatus?.signedIn ? 'uses installed kiro-cli' : 'device login flow',
    },
    {
      label: 'Check / Sign in to Claude Code',
      value: 'claude-login',
      hint: claudeStatus?.signedIn ? 'uses installed claude CLI' : 'browser login flow',
    },
    {
      label: 'Disconnect account (Antigravity / Kiro / Claude Code)',
      value: 'disconnect',
      hint: 'Sign out of isolated agy, kiro-cli, or claude',
      disabled: !agyStatus?.signedIn && !kiroStatus?.signedIn && !claudeStatus?.signedIn,
    },
    {
      label: 'Uninstall Agent Bridge from OpenCode / Pi',
      value: 'uninstall',
      hint: 'Removes only Agent Bridge config entries',
    },
    { label: 'Refresh status', value: 'refresh' },
    { label: 'Exit', value: 'exit' },
  ]

  const completedSteps = [steps.hosts, steps.release, steps.agy, steps.kiro, steps.claude, steps.codex].filter(
    (s) => s.state !== 'loading',
  ).length

  return (
    <Box flexDirection="column" padding={1}>
      <Box borderStyle="round" borderColor="cyan" paddingX={2} paddingY={0} flexDirection="column">
        <Box flexDirection="row" justifyContent="space-between">
          <Text bold color="cyan">
            Agent Bridge Installer v{version}
          </Text>
          {newerReleaseExists ? (
            <Text color="yellow">  ↑ v{release?.latestVersion} available (re-run install script)</Text>
          ) : installedAnyHost && !runtimeOutdated && screen.id !== 'scanning' ? (
            <Text color="green">  ✓ Up to date</Text>
          ) : null}
        </Box>
        <Text color="gray">
          Unified Antigravity (isolated ACP), Kiro (ACP v3), Claude Code & Codex across OpenCode, Pi, Claude Code & Codex
        </Text>
      </Box>

      {screen.id === 'scanning' ? (
        <Box marginTop={1} flexDirection="column" borderStyle="single" borderColor="cyan" paddingX={1}>
          <Text bold color="cyan">
            Checking environment ({completedSteps}/6)...
          </Text>
          <Box marginTop={1} flexDirection="column">
            <StepLoaderRow label="OpenCode, Pi & Codex" state={steps.hosts.state} detail={steps.hosts.detail} spinner={scanSpinner} />
            <StepLoaderRow label="GitHub Release" state={steps.release.state} detail={steps.release.detail} spinner={scanSpinner} />
            <StepLoaderRow label="Antigravity (agy)" state={steps.agy.state} detail={steps.agy.detail} spinner={scanSpinner} />
            <StepLoaderRow label="Kiro (kiro-cli)" state={steps.kiro.state} detail={steps.kiro.detail} spinner={scanSpinner} />
            <StepLoaderRow label="Claude Code" state={steps.claude.state} detail={steps.claude.detail} spinner={scanSpinner} />
            <StepLoaderRow label="Codex (codex-shim)" state={steps.codex.state} detail={steps.codex.detail} spinner={scanSpinner} />
          </Box>
        </Box>
      ) : env ? (
        <Box marginTop={1} flexDirection="column" borderStyle="single" borderColor="gray" paddingX={1}>
          <StatusRow
            label="OpenCode"
            ok={env.opencodeConfig.installed}
            detail={
              env.opencodeConfig.installed
                ? `configured${env.opencodeBin.version ? ` (v${env.opencodeBin.version})` : ''}${runtimeVer ? ` · bridge v${runtimeVer}` : ''}`
                : env.opencodeBin.installed
                  ? `CLI v${env.opencodeBin.version ?? '?'} detected · not configured`
                  : 'CLI not found on PATH'
            }
          />
          <StatusRow
            label="Pi"
            ok={env.piConfig.installed}
            detail={
              env.piConfig.installed
                ? `configured${env.piBin.version ? ` (v${env.piBin.version})` : ''}${runtimeVer ? ` · bridge v${runtimeVer}` : ''}`
                : env.piBin.installed
                  ? `CLI v${env.piBin.version ?? '?'} detected · not configured`
                  : 'CLI not found on PATH'
            }
          />
          <StatusRow
            label="Claude Code Host"
            ok={env.claudeConfig.installed}
            detail={
              !env.claudeBin.installed
                ? 'Claude CLI not found on PATH (will be skipped)'
                : env.claudeConfig.installed
                  ? `configured (${env.claudeConfig.installMode ?? 'plugin'} · settings.json untouched)`
                  : `Claude CLI v${env.claudeBin.version ?? '?'} detected · not configured`
            }
          />
          <StatusRow
            label="Codex (codex-shim)"
            ok={env.codexConfig.installed}
            detail={
              !env.codexBin.installed
                ? 'Codex CLI not found on PATH (will be skipped)'
                : env.codexConfig.installed
                  ? `configured${env.codexShimBin.installed ? ' · codex-shim ready' : ' · install codex-shim'}${env.codexBridgeRunning ? ' · bridge running' : ''}`
                  : `Codex CLI v${env.codexBin.version ?? '?'} detected · not configured`
            }
          />
          <StatusRow label="Antigravity (agy)" ok={Boolean(agyStatus?.signedIn)} detail={agySummary} />
          <StatusRow label="Kiro (kiro-cli)" ok={Boolean(kiroStatus?.signedIn)} detail={kiroSummary} />
          <StatusRow label="Claude Code" ok={Boolean(claudeStatus?.signedIn)} detail={claudeSummary} />
          <StatusRow label="Codex Models" ok={Boolean(codexStatus?.signedIn)} detail={codexSummary} />
        </Box>
      ) : null}

      <Box marginTop={1} flexDirection="column">
        {screen.id === 'working' ? <Spinner label={screen.label} /> : null}

        {screen.id === 'menu' ? (
          <Box flexDirection="column">
            <Text bold>Select an action:</Text>
            <Box marginTop={1}>
              <SelectMenu
                options={menuOptions}
                onSelect={(choice) => {
                  if (choice === 'update') void handleSmartUpdate()
                  else if (choice === 'install') setScreen({ id: 'install-select' })
                  else if (choice === 'uninstall') setScreen({ id: 'uninstall-select' })
                  else if (choice === 'disconnect') setScreen({ id: 'disconnect-select' })
                  else if (choice === 'agy-login') void startAgyLogin()
                  else if (choice === 'kiro-login') void startKiroLogin()
                  else if (choice === 'claude-login') void startClaudeLogin()
                  else if (choice === 'refresh') void refreshAll()
                  else if (choice === 'exit') void bridge.closeAll().finally(() => exit())
                }}
              />
            </Box>
            <Box marginTop={1}>
              <Text color="gray" dimColor>
                ↑/↓ or j/k to navigate · Enter to select · q to quit
              </Text>
            </Box>
          </Box>
        ) : null}

        {screen.id === 'install-select' ? (
          <Box flexDirection="column">
            <Text bold>Install Agent Bridge for which client(s)?</Text>
            <Text color="gray">Backs up existing configs before editing. Never includes statusline or better-diff.</Text>
            <Box marginTop={1}>
              <SelectMenu<InstallTarget | 'back'>
                options={[
                  {
                    label: 'All detected hosts: OpenCode + Pi + Claude Code + Codex (Recommended)',
                    value: 'all',
                    hint: 'Auto-skips Claude Code / Codex if their CLI is not installed',
                  },
                  { label: 'OpenCode only', value: 'opencode', hint: paths.opencodeConfigPath },
                  { label: 'Pi only', value: 'pi', hint: paths.piSettingsPath },
                  {
                    label: 'Claude Code only (auto-discovered skills-dir plugin)',
                    value: 'claude',
                    hint: env?.claudeBin.installed ? paths.claudeSkillsPluginDir : 'claude CLI not detected',
                    disabled: !env?.claudeBin.installed,
                  },
                  {
                    label: 'Codex only (via codex-shim)',
                    value: 'codex',
                    hint: env?.codexBin.installed ? paths.codexShimModelsPath : 'codex CLI not detected',
                    disabled: !env?.codexBin.installed,
                  },
                  { label: '← Back', value: 'back' },
                ]}
                onCancel={() => setScreen({ id: 'menu' })}
                onSelect={(value) => {
                  if (value === 'back') setScreen({ id: 'menu' })
                  else void handleInstall(value)
                }}
              />
            </Box>
          </Box>
        ) : null}

        {screen.id === 'uninstall-select' ? (
          <Box flexDirection="column">
            <Text bold>Remove Agent Bridge from which client(s)?</Text>
            <Box marginTop={1}>
              <SelectMenu<InstallTarget | 'back'>
                options={[
                  { label: 'All hosts (+ remove runtime)', value: 'all' },
                  { label: 'OpenCode only', value: 'opencode' },
                  { label: 'Pi only', value: 'pi' },
                  { label: 'Claude Code only (skills-dir plugin)', value: 'claude' },
                  { label: 'Codex only (codex-shim models + MCP block)', value: 'codex' },
                  { label: '← Back', value: 'back' },
                ]}
                onCancel={() => setScreen({ id: 'menu' })}
                onSelect={(value) => {
                  if (value === 'back') setScreen({ id: 'menu' })
                  else void handleUninstall(value)
                }}
              />
            </Box>
          </Box>
        ) : null}

        {screen.id === 'disconnect-select' ? (
          <Box flexDirection="column">
            <Text bold>Disconnect which account?</Text>
            <Box marginTop={1}>
              <SelectMenu<'agy' | 'kiro' | 'claude' | 'back'>
                options={[
                  {
                    label: 'Disconnect Google Antigravity (isolated profile)',
                    value: 'agy',
                    hint: 'Leaves main terminal agy untouched',
                    disabled: !agyStatus?.signedIn,
                  },
                  {
                    label: 'Disconnect Kiro (runs `kiro-cli logout`)',
                    value: 'kiro',
                    hint: 'Signs out of installed kiro-cli',
                    disabled: !kiroStatus?.signedIn,
                  },
                  {
                    label: 'Disconnect Claude Code (runs `claude auth logout`)',
                    value: 'claude',
                    hint: 'Signs out of installed claude CLI',
                    disabled: !claudeStatus?.signedIn,
                  },
                  { label: '← Back', value: 'back' },
                ]}
                onCancel={() => setScreen({ id: 'menu' })}
                onSelect={(value) => {
                  if (value === 'back') setScreen({ id: 'menu' })
                  else void handleDisconnect(value)
                }}
              />
            </Box>
          </Box>
        ) : null}

        {screen.id === 'agy-paste' ? (
          <Box flexDirection="column">
            <Text color="green">Google sign-in opened in your browser (isolated profile: {screen.profileDir}).</Text>
            <Text color="gray">
              Google will display an authorization code to copy. Paste it below — your main terminal `agy` stays untouched.
            </Text>
            <Box marginTop={1}>
              <TextPrompt
                label="Authorization code (or full redirect URL):"
                placeholder="Paste code here..."
                onCancel={() => {
                  void bridge.antigravity.resetLogin()
                  setScreen({ id: 'menu' })
                }}
                onSubmit={(code) => void submitAgyCode(code)}
              />
            </Box>
          </Box>
        ) : null}

        {screen.id === 'kiro-wait' ? (
          <Box flexDirection="column">
            <Spinner label="Waiting for Kiro browser authorization..." />
            <Box marginTop={1} flexDirection="column">
              {screen.flow.userCode ? (
                <Text bold color="yellow">
                  Device code: {screen.flow.userCode}
                </Text>
              ) : null}
              {screen.flow.url ? <Text color="cyan">URL: {screen.flow.url}</Text> : null}
              <Text color="gray">{screen.flow.instructions}</Text>
            </Box>
          </Box>
        ) : null}

        {screen.id === 'claude-wait' ? (
          <Box flexDirection="column">
            <Spinner label="Waiting for Claude Code browser authorization..." />
            <Box marginTop={1} flexDirection="column">
              {screen.flow.url ? <Text color="cyan">URL: {screen.flow.url}</Text> : null}
              <Text color="gray">{screen.flow.instructions}</Text>
            </Box>
          </Box>
        ) : null}

        {screen.id === 'result' ? (
          <Box
            flexDirection="column"
            borderStyle="round"
            borderColor={screen.tone === 'error' ? 'red' : screen.tone === 'success' ? 'green' : 'cyan'}
            paddingX={1}
          >
            <Text bold color={screen.tone === 'error' ? 'red' : screen.tone === 'success' ? 'green' : 'cyan'}>
              {screen.title}
            </Text>
            <Box marginTop={1} flexDirection="column">
              {screen.lines.map((line, idx) => (
                <Text key={idx}>{line}</Text>
              ))}
            </Box>
            <Box marginTop={1}>
              <Text color="gray" dimColor>
                Press Enter or Esc to return to the menu
              </Text>
            </Box>
          </Box>
        ) : null}
      </Box>
    </Box>
  )
}
