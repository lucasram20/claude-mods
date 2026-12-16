import { useCallback, useEffect, useState } from 'react'
import { Box, Text, useApp, useInput } from 'ink'
import type { AgentBridge } from '../../core/bridge.ts'
import type { KiroLoginFlow } from '../../core/providers/kiro.ts'
import { createCliBridge, fetchAuthStatus, openAuthUrl, type BridgeAuthStatus } from './auth.ts'
import { SelectMenu, type SelectOption } from './components/SelectMenu.tsx'
import { TextPrompt } from './components/TextPrompt.tsx'
import {
  inspectEnvironment,
  installAgentBridge,
  resolveInstallerPaths,
  uninstallAgentBridge,
  type EnvironmentReport,
  type InstallTarget,
} from './installer.ts'

type Screen =
  | { id: 'loading'; label: string }
  | { id: 'menu' }
  | { id: 'install-select' }
  | { id: 'uninstall-select' }
  | { id: 'disconnect-select' }
  | { id: 'agy-paste'; url: string; profileDir: string }
  | { id: 'kiro-wait'; flow: KiroLoginFlow }
  | { id: 'result'; title: string; tone: 'success' | 'error' | 'info'; lines: string[] }

function Spinner({ label }: { label: string }) {
  const frames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']
  const [frame, setFrame] = useState(0)
  useEffect(() => {
    const timer = setInterval(() => setFrame((n) => (n + 1) % frames.length), 80)
    return () => clearInterval(timer)
  }, [])
  return (
    <Text color="cyan">
      {frames[frame]} {label}
    </Text>
  )
}

function StatusRow({
  label,
  ok,
  detail,
}: {
  label: string
  ok: boolean
  detail: string
}) {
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
  const [auth, setAuth] = useState<BridgeAuthStatus | undefined>()
  const [screen, setScreen] = useState<Screen>({ id: 'loading', label: 'Scanning OpenCode, Pi, Antigravity & Kiro...' })

  const refreshAll = useCallback(async () => {
    setScreen({ id: 'loading', label: 'Scanning OpenCode, Pi, Antigravity & Kiro...' })
    const [nextEnv, nextAuth] = await Promise.all([inspectEnvironment(paths), fetchAuthStatus(bridge)])
    setEnv(nextEnv)
    setAuth(nextAuth)
    setScreen({ id: 'menu' })
  }, [bridge, paths])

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
      if (screen.id === 'menu' && (input === 'q' || (key.ctrl && input === 'c'))) {
        void bridge.closeAll().finally(() => exit())
      }
    },
    { isActive: screen.id === 'result' || screen.id === 'menu' },
  )

  const handleInstall = async (target: InstallTarget) => {
    setScreen({ id: 'loading', label: `Installing Agent Bridge for ${target}...` })
    try {
      const res = await installAgentBridge(target, paths)
      const lines: string[] = [
        `Runtime synced to: ${res.runtimeDir}`,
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
        ...res.warnings.map((w) => `Note: ${w}`),
        '',
        'Next steps:',
        '  • In OpenCode: run /agy-login (isolated profile) or /kiro-login, then pick models in /models',
        '  • In Pi: run /agy-login or /kiro-login, pick models in /model, and Shift+Tab for effort levels',
        '  • Disconnect anytime via /agy-logout, /kiro-logout, or this installer CLI',
      ]
      setScreen({ id: 'result', title: 'Agent Bridge Installed', tone: 'success', lines })
    } catch (error) {
      setScreen({
        id: 'result',
        title: 'Install Failed',
        tone: 'error',
        lines: [(error as Error).message],
      })
    }
  }

  const handleUninstall = async (target: InstallTarget) => {
    setScreen({ id: 'loading', label: `Removing Agent Bridge from ${target}...` })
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
      if (res.runtimeRemoved) {
        lines.push(`Removed runtime directory: ${paths.runtimeDir}`)
      }
      lines.push('', 'Your main agy CLI and kiro-cli accounts were not modified.')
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
    setScreen({ id: 'loading', label: 'Starting isolated Google Antigravity sign-in...' })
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
    setScreen({ id: 'loading', label: 'Verifying authorization code & probing models...' })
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
    setScreen({ id: 'loading', label: 'Checking installed Kiro CLI account...' })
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

  const handleDisconnect = async (which: 'agy' | 'kiro') => {
    setScreen({
      id: 'loading',
      label: which === 'agy' ? 'Disconnecting isolated Antigravity profile...' : 'Running `kiro-cli logout`...',
    })
    const res = which === 'agy' ? await bridge.antigravity.logout() : await bridge.kiro.logout()
    setScreen({
      id: 'result',
      title: res.ok
        ? which === 'agy'
          ? 'Antigravity Disconnected'
          : 'Kiro Disconnected'
        : 'Disconnect Failed',
      tone: res.ok ? 'info' : 'error',
      lines: res.ok
        ? which === 'agy'
          ? [
              `Cleared isolated token in ${paths.antigravityProfileDir}.`,
              'Your main terminal `agy` CLI account was NOT affected.',
            ]
          : ['Signed out of `kiro-cli` on this machine.']
        : [res.error ?? 'Unknown error'],
    })
  }

  const agySummary = !auth?.antigravity.installed
    ? 'not installed (https://antigravity.google/docs/install)'
    : auth.antigravity.signedIn
      ? `signed in (isolated) · ${auth.antigravity.models?.length ?? 0} models`
      : `installed${auth.antigravity.version ? ` v${auth.antigravity.version}` : ''} · signed out (isolated)`

  const kiroSummary = !auth?.kiro.installed
    ? 'not installed (https://kiro.dev/cli)'
    : auth.kiro.signedIn
      ? `signed in (${auth.kiro.account ?? 'kiro-cli'}) · ${auth.kiro.models?.length ?? 0} models`
      : `installed${auth.kiro.version ? ` v${auth.kiro.version}` : ''} · signed out`

  const menuOptions: SelectOption[] = [
    {
      label: 'Install / Update Agent Bridge (OpenCode & Pi)',
      value: 'install',
      hint: 'Configures agy-acp & kiro-acp providers safely with backups',
    },
    {
      label: 'Sign in to Google Antigravity (Isolated Profile)',
      value: 'agy-login',
      hint: auth?.antigravity.signedIn ? 'already signed in' : 'isolated from main agy CLI',
    },
    {
      label: 'Check / Sign in to Kiro CLI',
      value: 'kiro-login',
      hint: auth?.kiro.signedIn ? 'uses installed kiro-cli' : 'device login flow',
    },
    {
      label: 'Disconnect account (Antigravity / Kiro)',
      value: 'disconnect',
      hint: 'Sign out of isolated agy or kiro-cli',
      disabled: !auth?.antigravity.signedIn && !auth?.kiro.signedIn,
    },
    {
      label: 'Uninstall Agent Bridge from OpenCode / Pi',
      value: 'uninstall',
      hint: 'Removes only Agent Bridge config entries',
    },
    {
      label: 'Refresh status',
      value: 'refresh',
    },
    {
      label: 'Exit',
      value: 'exit',
    },
  ]

  return (
    <Box flexDirection="column" padding={1}>
      <Box borderStyle="round" borderColor="cyan" paddingX={2} paddingY={0} flexDirection="column">
        <Text bold color="cyan">
          Agent Bridge Installer v{version}
        </Text>
        <Text color="gray">
          Google Antigravity (isolated ACP) & Kiro (ACP v3) native model providers for OpenCode and Pi
        </Text>
      </Box>

      {env ? (
        <Box marginTop={1} flexDirection="column" borderStyle="single" borderColor="gray" paddingX={1}>
          <StatusRow
            label="OpenCode"
            ok={env.opencodeConfig.installed}
            detail={
              env.opencodeConfig.installed
                ? `configured${env.opencodeBin.version ? ` (v${env.opencodeBin.version})` : ''}`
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
                ? `configured${env.piBin.version ? ` (v${env.piBin.version})` : ''}`
                : env.piBin.installed
                  ? `CLI v${env.piBin.version ?? '?'} detected · not configured`
                  : 'CLI not found on PATH'
            }
          />
          <StatusRow label="Antigravity (agy)" ok={Boolean(auth?.antigravity.signedIn)} detail={agySummary} />
          <StatusRow label="Kiro (kiro-cli)" ok={Boolean(auth?.kiro.signedIn)} detail={kiroSummary} />
        </Box>
      ) : null}

      <Box marginTop={1} flexDirection="column">
        {screen.id === 'loading' ? <Spinner label={screen.label} /> : null}

        {screen.id === 'menu' ? (
          <Box flexDirection="column">
            <Text bold>Select an action:</Text>
            <Box marginTop={1}>
              <SelectMenu
                options={menuOptions}
                onSelect={(choice) => {
                  if (choice === 'install') setScreen({ id: 'install-select' })
                  else if (choice === 'uninstall') setScreen({ id: 'uninstall-select' })
                  else if (choice === 'disconnect') setScreen({ id: 'disconnect-select' })
                  else if (choice === 'agy-login') void startAgyLogin()
                  else if (choice === 'kiro-login') void startKiroLogin()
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
                  { label: 'OpenCode + Pi (Recommended)', value: 'all', hint: 'Installs both plugins from ~/.agent-bridge/runtime' },
                  { label: 'OpenCode only', value: 'opencode', hint: paths.opencodeConfigPath },
                  { label: 'Pi only', value: 'pi', hint: paths.piSettingsPath },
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
                  { label: 'OpenCode + Pi (+ remove runtime)', value: 'all' },
                  { label: 'OpenCode only', value: 'opencode' },
                  { label: 'Pi only', value: 'pi' },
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
              <SelectMenu<'agy' | 'kiro' | 'back'>
                options={[
                  {
                    label: 'Disconnect Google Antigravity (isolated profile)',
                    value: 'agy',
                    hint: 'Leaves main terminal agy untouched',
                    disabled: !auth?.antigravity.signedIn,
                  },
                  {
                    label: 'Disconnect Kiro (runs `kiro-cli logout`)',
                    value: 'kiro',
                    hint: 'Signs out of installed kiro-cli',
                    disabled: !auth?.kiro.signedIn,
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

        {screen.id === 'result' ? (
          <Box flexDirection="column" borderStyle="round" borderColor={screen.tone === 'error' ? 'red' : screen.tone === 'success' ? 'green' : 'cyan'} paddingX={1}>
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
