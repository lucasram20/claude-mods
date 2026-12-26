import type { Plugin } from '@opencode/plugin/tui'
import { PERMISSION_MODES, type PermissionMode, type ProviderStatus } from '../core/types.ts'
import { AgentBridgeRpc } from './rpc.ts'

interface StatusResponse {
  antigravity: ProviderStatus
  kiro: ProviderStatus
  claude: ProviderStatus
  codex?: ProviderStatus
  permissionMode: PermissionMode
  kiroAgent?: string
  sessions: readonly { sessionId: string; provider: string; model?: string; turns: number }[]
}

interface AgyStartResponse {
  ok: boolean
  alreadySignedIn?: boolean
  url?: string
  profileDir?: string
  modelsCount?: number
  error?: string
}

interface KiroStartResponse {
  ok: boolean
  alreadySignedIn?: boolean
  account?: string
  url?: string
  userCode?: string
  instructions?: string
  modelsCount?: number
  error?: string
}

interface SimpleResult {
  ok: boolean
  modelsCount?: number
  error?: string
}

const MODE_DESCRIPTIONS: Readonly<Record<PermissionMode, string>> = {
  host: 'Follow OpenCode agent permissions (Build / Plan / opencode.json rules — default)',
  supervised: 'Auto-allow workspace reads; prompt on writes, reviews, and shell commands',
  'auto-edits': 'Auto-allow reads and in-workspace edits; prompt on shell commands',
  'full-access': 'Auto-approve one-time grants (Kiro autopilot on; agy, Claude & Codex allow_once)',
  'read-only': 'Allow workspace reads only; deny all writes and commands',
}

export function createOpenCodeTuiPlugin(): Plugin.Definition {
  return {
    id: 'agent-bridge.tui',
    setup(context: Plugin.Context) {
      const rpc = () => context.client.rpc(AgentBridgeRpc)
      const loc = () => (context.location ? { location: context.location } : undefined)

      const runAgyLogin = async () => {
        context.ui.toast.show({
          title: 'Antigravity (ACP Isolated)',
          message: 'Checking isolated Antigravity CLI profile...',
          variant: 'info',
        })
        let started: AgyStartResponse
        try {
          started = (await rpc().agyLoginStart({}, loc())) as AgyStartResponse
        } catch (error) {
          await context.ui.dialog.alert({
            title: 'Antigravity Sign-In Failed',
            message: (error as Error).message,
          })
          return
        }

        if (!started.ok) {
          await context.ui.dialog.alert({
            title: 'Antigravity Sign-In Unavailable',
            message: started.error ?? 'Could not start isolated `agy acp --login`.',
          })
          return
        }

        if (started.alreadySignedIn) {
          context.ui.toast.show({
            title: 'Antigravity Ready',
            message: `Already signed in (${started.modelsCount ?? 0} models in /models under agy-acp).`,
            variant: 'success',
          })
          return
        }

        const code = await context.ui.dialog.prompt({
          title: 'Google Antigravity Sign-In (Isolated Profile)',
          description: [
            'Google sign-in opened in your browser (separate from your main agy CLI login).',
            'Paste the authorization code below and press Enter:',
          ].join('\n'),
          placeholder: 'Paste authorization code here...',
        })

        if (!code || !code.trim()) {
          await rpc().agyLoginCancel({}, loc()).catch(() => undefined)
          context.ui.toast.show({
            title: 'Antigravity Sign-In',
            message: 'Sign-in cancelled.',
            variant: 'warning',
          })
          return
        }

        context.ui.toast.show({
          title: 'Antigravity Sign-In',
          message: 'Completing sign-in and loading models...',
          variant: 'info',
        })

        const finished = (await rpc().agyLoginSubmit({ code: code.trim() }, loc())) as SimpleResult
        if (finished.ok) {
          context.ui.toast.show({
            title: 'Antigravity Ready',
            message: `Signed in! ${finished.modelsCount ?? 0} models added to /models (provider: agy-acp). You can close the Google browser tab.`,
            variant: 'success',
          })
        } else {
          await context.ui.dialog.alert({
            title: 'Antigravity Sign-In Failed',
            message: `${finished.error ?? 'Authorization code was rejected.'}\n\nCodes only work once — run /agy-login to try again.`,
          })
        }
      }

      const runKiroLogin = async () => {
        context.ui.toast.show({
          title: 'Kiro (ACP v3)',
          message: 'Checking installed Kiro CLI account...',
          variant: 'info',
        })
        let started: KiroStartResponse
        try {
          started = (await rpc().kiroLoginStart({}, loc())) as KiroStartResponse
        } catch (error) {
          await context.ui.dialog.alert({
            title: 'Kiro Sign-In Failed',
            message: (error as Error).message,
          })
          return
        }

        if (!started.ok) {
          await context.ui.dialog.alert({
            title: 'Kiro CLI Unavailable',
            message: started.error ?? 'Install Kiro CLI from https://kiro.dev/cli and try again.',
          })
          return
        }

        if (started.alreadySignedIn) {
          context.ui.toast.show({
            title: 'Kiro Ready',
            message: `Using installed kiro-cli account (${started.account ?? 'signed in'}) — ${started.modelsCount ?? 0} models in /models (provider: kiro-acp).`,
            variant: 'success',
          })
          return
        }

        context.ui.toast.show({
          title: 'Kiro Device Sign-In',
          message: started.userCode ? `Device code: ${started.userCode} (browser opened)` : 'Browser opened for Kiro sign-in...',
          variant: 'info',
        })

        // Show clear dialog with URL + device code while waiting for authorization in the browser.
        const waitPromise = rpc().kiroLoginWait({}, loc()) as Promise<SimpleResult>
        const proceed = await context.ui.dialog.confirm({
          title: 'Kiro CLI Sign-In',
          message: [
            started.instructions ?? 'Complete sign-in in your browser.',
            started.userCode ? `\nDevice Code: ${started.userCode}` : '',
            started.url ? `\nURL: ${started.url}` : '',
            '\nPress Continue once you have authorized in the browser, or Cancel to abort.',
          ]
            .filter(Boolean)
            .join('\n'),
          label: { confirm: 'Continue', cancel: 'Cancel' },
        })

        if (!proceed) {
          await rpc().kiroLoginCancel({}, loc()).catch(() => undefined)
          context.ui.toast.show({ title: 'Kiro Sign-In', message: 'Sign-in cancelled.', variant: 'warning' })
          return
        }

        const finished = await waitPromise
        if (finished.ok) {
          context.ui.toast.show({
            title: 'Kiro Ready',
            message: `Signed in! ${finished.modelsCount ?? 0} models added to /models (provider: kiro-acp).`,
            variant: 'success',
          })
        } else {
          await context.ui.dialog.alert({
            title: 'Kiro Sign-In Failed',
            message: finished.error ?? 'kiro-cli login did not complete.',
          })
        }
      }

      const runAgyLogout = async () => {
        const confirmed = await context.ui.dialog.confirm({
          title: 'Disconnect Antigravity (Isolated Profile)',
          message:
            'Remove the isolated Antigravity ACP login and unload agy-acp models?\n\nYour main terminal `agy` CLI account will NOT be affected.',
          label: { confirm: 'Disconnect', cancel: 'Cancel' },
        })
        if (!confirmed) return
        const result = (await rpc().agyLogout({}, loc())) as SimpleResult
        if (result.ok) {
          context.ui.toast.show({
            title: 'Antigravity Disconnected',
            message: 'Isolated Antigravity ACP account signed out and agy-acp models removed.',
            variant: 'info',
          })
        } else {
          await context.ui.dialog.alert({
            title: 'Antigravity Disconnect Failed',
            message: result.error ?? 'Could not disconnect isolated Antigravity profile.',
          })
        }
      }

      const runKiroLogout = async () => {
        const confirmed = await context.ui.dialog.confirm({
          title: 'Disconnect Kiro (kiro-cli)',
          message:
            'Sign out of `kiro-cli` on this machine and unload kiro-acp models?\n\nBecause Kiro ACP uses your installed `kiro-cli` account, this runs `kiro-cli logout`.',
          label: { confirm: 'Disconnect', cancel: 'Cancel' },
        })
        if (!confirmed) return
        const result = (await rpc().kiroLogout({}, loc())) as SimpleResult
        if (result.ok) {
          context.ui.toast.show({
            title: 'Kiro Disconnected',
            message: 'Signed out of kiro-cli and removed kiro-acp models.',
            variant: 'info',
          })
        } else {
          await context.ui.dialog.alert({
            title: 'Kiro Disconnect Failed',
            message: result.error ?? 'Could not run `kiro-cli logout`.',
          })
        }
      }

      const runClaudeLogin = async () => {
        context.ui.toast.show({
          title: 'Claude Code (CLI)',
          message: 'Checking installed Claude Code account...',
          variant: 'info',
        })
        let started: KiroStartResponse
        try {
          started = (await rpc().claudeLoginStart({}, loc())) as KiroStartResponse
        } catch (error) {
          await context.ui.dialog.alert({
            title: 'Claude Code Sign-In Failed',
            message: (error as Error).message,
          })
          return
        }

        if (!started.ok) {
          await context.ui.dialog.alert({
            title: 'Claude Code Unavailable',
            message: started.error ?? 'Install Claude Code from https://code.claude.com/docs/en/setup and try again.',
          })
          return
        }

        if (started.alreadySignedIn) {
          context.ui.toast.show({
            title: 'Claude Code Ready',
            message: `Using installed claude CLI account (${started.account ?? 'signed in'}) — ${started.modelsCount ?? 0} models in /models (provider: claude-acp).`,
            variant: 'success',
          })
          return
        }

        const waitPromise = rpc().claudeLoginWait({}, loc()) as Promise<SimpleResult>
        const proceed = await context.ui.dialog.confirm({
          title: 'Claude Code Sign-In',
          message: [
            started.instructions ?? 'Complete sign-in in your browser.',
            started.url ? `\nURL: ${started.url}` : '',
            '\nPress Continue once you have authorized in the browser, or Cancel to abort.',
          ]
            .filter(Boolean)
            .join('\n'),
          label: { confirm: 'Continue', cancel: 'Cancel' },
        })

        if (!proceed) {
          await rpc().claudeLoginCancel({}, loc()).catch(() => undefined)
          context.ui.toast.show({ title: 'Claude Code Sign-In', message: 'Sign-in cancelled.', variant: 'warning' })
          return
        }

        const finished = await waitPromise
        if (finished.ok) {
          context.ui.toast.show({
            title: 'Claude Code Ready',
            message: `Signed in! ${finished.modelsCount ?? 0} models added to /models (provider: claude-acp).`,
            variant: 'success',
          })
        } else {
          await context.ui.dialog.alert({
            title: 'Claude Code Sign-In Failed',
            message: finished.error ?? 'claude auth login did not complete.',
          })
        }
      }

      const runClaudeLogout = async () => {
        const confirmed = await context.ui.dialog.confirm({
          title: 'Disconnect Claude Code (`claude`)',
          message:
            'Sign out of `claude` on this machine and unload claude-acp models?\n\nThis runs `claude auth logout`.',
          label: { confirm: 'Disconnect', cancel: 'Cancel' },
        })
        if (!confirmed) return
        const result = (await rpc().claudeLogout({}, loc())) as SimpleResult
        if (result.ok) {
          context.ui.toast.show({
            title: 'Claude Code Disconnected',
            message: 'Signed out of claude CLI and removed claude-acp models.',
            variant: 'info',
          })
        } else {
          await context.ui.dialog.alert({
            title: 'Claude Code Disconnect Failed',
            message: result.error ?? 'Could not run `claude auth logout`.',
          })
        }
      }

      const runCodexLogin = async () => {
        context.ui.toast.show({
          title: 'Codex (App Server)',
          message: 'Checking installed Codex CLI account & codex-shim catalog...',
          variant: 'info',
        })
        let started: KiroStartResponse
        try {
          started = (await rpc().codexLoginStart({}, loc())) as KiroStartResponse
        } catch (error) {
          await context.ui.dialog.alert({
            title: 'Codex Sign-In Failed',
            message: (error as Error).message,
          })
          return
        }

        if (!started.ok) {
          await context.ui.dialog.alert({
            title: 'Codex Unavailable',
            message: started.error ?? 'Install Codex CLI from https://developers.openai.com/codex/cli and try again.',
          })
          return
        }

        if (started.alreadySignedIn) {
          context.ui.toast.show({
            title: 'Codex Ready',
            message: `Using installed codex CLI (${started.account ?? 'ready'}) — ${started.modelsCount ?? 0} models in /models (provider: codex-acp).`,
            variant: 'success',
          })
          return
        }

        const waitPromise = rpc().codexLoginWait({}, loc()) as Promise<SimpleResult>
        const proceed = await context.ui.dialog.confirm({
          title: 'Codex CLI Sign-In',
          message: [
            started.instructions ?? 'Complete Codex sign-in in your browser.',
            started.userCode ? `\nDevice code: ${started.userCode}` : '',
            started.url ? `\nURL: ${started.url}` : '',
            '\nPress Continue once you have authorized in the browser, or Cancel to abort.',
          ]
            .filter(Boolean)
            .join('\n'),
          label: { confirm: 'Continue', cancel: 'Cancel' },
        })

        if (!proceed) {
          await rpc().codexLoginCancel({}, loc()).catch(() => undefined)
          context.ui.toast.show({ title: 'Codex Sign-In', message: 'Sign-in cancelled.', variant: 'warning' })
          return
        }

        const finished = await waitPromise
        if (finished.ok) {
          context.ui.toast.show({
            title: 'Codex Ready',
            message: `Signed in! ${finished.modelsCount ?? 0} models added to /models (provider: codex-acp).`,
            variant: 'success',
          })
        } else {
          await context.ui.dialog.alert({
            title: 'Codex Sign-In Failed',
            message: finished.error ?? 'codex login did not complete.',
          })
        }
      }

      const runCodexLogout = async () => {
        const confirmed = await context.ui.dialog.confirm({
          title: 'Disconnect Codex (`codex`)',
          message:
            'Sign out of `codex` on this machine and unload codex-acp models?\n\nThis runs `codex logout`.',
          label: { confirm: 'Disconnect', cancel: 'Cancel' },
        })
        if (!confirmed) return
        const result = (await rpc().codexLogout({}, loc())) as SimpleResult
        if (result.ok) {
          context.ui.toast.show({
            title: 'Codex Disconnected',
            message: 'Signed out of codex CLI and removed codex-acp models.',
            variant: 'info',
          })
        } else {
          await context.ui.dialog.alert({
            title: 'Codex Disconnect Failed',
            message: result.error ?? 'Could not run `codex logout`.',
          })
        }
      }

      const openControlPanel = async () => {
        let status: StatusResponse
        try {
          status = (await rpc().status({}, loc())) as StatusResponse
        } catch (error) {
          await context.ui.dialog.alert({
            title: 'Agent Bridge Unavailable',
            message: (error as Error).message,
          })
          return
        }

        const agySummary = !status.antigravity.installed
          ? 'Not installed'
          : status.antigravity.signedIn
            ? `Signed in · ${status.antigravity.models?.length ?? 0} models (agy-acp)`
            : 'Signed out (isolated profile)'

        const kiroSummary = !status.kiro.installed
          ? 'Not installed'
          : status.kiro.signedIn
            ? `Signed in (${status.kiro.account ?? 'kiro-cli'}) · ${status.kiro.models?.length ?? 0} models (kiro-acp)`
            : 'Signed out'

        const claudeSummary = !status.claude?.installed
          ? 'Not installed'
          : status.claude.signedIn
            ? `Signed in (${status.claude.account ?? 'claude'}) · ${status.claude.models?.length ?? 0} models (claude-acp)`
            : 'Signed out'

        const codexSummary = !status.codex?.installed
          ? 'Not installed'
          : status.codex.signedIn
            ? `Ready (${status.codex.account ?? 'codex'}) · ${status.codex.models?.length ?? 0} models (codex-acp)`
            : 'Signed out'

        const choice = await context.ui.dialog.select<string>({
          title: 'Agent Bridge — Antigravity, Kiro, Claude Code & Codex',
          placeholder: 'Choose an action...',
          options: [
            {
              title: 'Antigravity: Sign in (isolated profile)',
              value: 'agy-login',
              description: agySummary,
              footer: status.antigravity.profileDir,
            },
            ...(status.antigravity.signedIn
              ? [
                  {
                    title: 'Antigravity: Disconnect isolated account',
                    value: 'agy-logout',
                    description: 'Sign out of ~/.agent-bridge/antigravity without affecting main agy CLI',
                  },
                ]
              : []),
            {
              title: 'Kiro: Check / Sign in (kiro-cli)',
              value: 'kiro-login',
              description: kiroSummary,
            },
            ...(status.kiro.signedIn
              ? [
                  {
                    title: 'Kiro: Disconnect account (kiro-cli logout)',
                    value: 'kiro-logout',
                    description: 'Sign out of installed kiro-cli and unload kiro-acp models',
                  },
                ]
              : []),
            {
              title: 'Claude Code: Check / Sign in (claude)',
              value: 'claude-login',
              description: claudeSummary,
            },
            ...(status.claude?.signedIn
              ? [
                  {
                    title: 'Claude Code: Disconnect account (claude auth logout)',
                    value: 'claude-logout',
                    description: 'Sign out of installed claude CLI and unload claude-acp models',
                  },
                ]
              : []),
            {
              title: 'Codex: Check / Sign in (codex app-server)',
              value: 'codex-login',
              description: codexSummary,
            },
            ...(status.codex?.signedIn
              ? [
                  {
                    title: 'Codex: Disconnect account (codex logout)',
                    value: 'codex-logout',
                    description: 'Sign out of installed codex CLI and unload codex-acp models',
                  },
                ]
              : []),
            {
              title: 'Refresh models in /models',
              value: 'refresh',
              description: 'Re-probe agy acp, kiro-cli, claude, and codex and update the OpenCode model picker',
            },
            {
              title: `Permission mode: ${status.permissionMode}`,
              value: 'mode',
              description: MODE_DESCRIPTIONS[status.permissionMode],
            },
            {
              title: `Kiro agent: ${status.kiroAgent ?? 'default'}`,
              value: 'kiro-agent',
              description: status.kiro.agents?.length
                ? `Available: ${status.kiro.agents.map((a) => a.id).join(', ')}`
                : 'Uses Kiro default agent',
            },
            {
              title: `Close warm sessions (${status.sessions.length} active)`,
              value: 'close',
              description: 'Stops running agy / kiro-cli / claude / codex background processes',
            },
          ],
        })

        if (!choice) return
        if (choice === 'agy-login') return runAgyLogin()
        if (choice === 'agy-logout') return runAgyLogout()
        if (choice === 'kiro-login') return runKiroLogin()
        if (choice === 'kiro-logout') return runKiroLogout()
        if (choice === 'claude-login') return runClaudeLogin()
        if (choice === 'claude-logout') return runClaudeLogout()
        if (choice === 'codex-login') return runCodexLogin()
        if (choice === 'codex-logout') return runCodexLogout()
        if (choice === 'refresh') {
          const updated = (await rpc().refresh({}, loc())) as StatusResponse
          context.ui.toast.show({
            title: 'Agent Bridge Refreshed',
            message: `agy-acp: ${updated.antigravity.models?.length ?? 0} · kiro-acp: ${updated.kiro.models?.length ?? 0} · claude-acp: ${updated.claude?.models?.length ?? 0} · codex-acp: ${updated.codex?.models?.length ?? 0} models`,
            variant: 'success',
          })
          return
        }
        if (choice === 'mode') {
          const picked = await context.ui.dialog.select<PermissionMode>({
            title: 'ACP Permission Mode',
            current: status.permissionMode,
            options: PERMISSION_MODES.map((mode) => ({
              title: mode,
              value: mode,
              description: MODE_DESCRIPTIONS[mode],
            })),
          })
          if (picked) {
            await rpc().setMode({ permissionMode: picked }, loc())
            context.ui.toast.show({
              title: 'Permission Mode Updated',
              message: `ACP permission mode set to ${picked}.`,
              variant: 'success',
            })
          }
          return
        }
        if (choice === 'kiro-agent') {
          const agents = status.kiro.agents ?? [{ id: 'default', name: 'Kiro Default' }]
          const picked = await context.ui.dialog.select<string>({
            title: 'Select Kiro Agent',
            current: status.kiroAgent ?? 'default',
            options: agents.map((agent) => ({
              title: agent.name || agent.id,
              value: agent.id,
              ...(agent.description ? { description: agent.description } : {}),
            })),
          })
          if (picked) {
            await rpc().setKiroAgent({ agent: picked === 'default' ? '' : picked }, loc())
            context.ui.toast.show({
              title: 'Kiro Agent Updated',
              message: `Kiro ACP agent set to ${picked}.`,
              variant: 'success',
            })
          }
          return
        }
        if (choice === 'close') {
          await rpc().closeSessions({ provider: 'all' }, loc())
          context.ui.toast.show({
            title: 'Sessions Closed',
            message: 'All warm Antigravity, Kiro, and Claude Code background processes stopped.',
            variant: 'info',
          })
        }
      }

      context.keymap.layer(() => ({
        mode: 'global',
        commands: [
          {
            id: 'agent-bridge.agy-login',
            title: 'Antigravity: Sign in (isolated ACP)',
            description: 'Sign in to Google Antigravity CLI in an isolated profile and load agy-acp models',
            group: 'Agent Bridge',
            palette: true,
            slash: { name: 'agy-login' },
            run: () => void runAgyLogin(),
          },
          {
            id: 'agent-bridge.agy-logout',
            title: 'Antigravity: Disconnect (isolated ACP)',
            description: 'Disconnect isolated Antigravity ACP account without affecting your main agy CLI login',
            group: 'Agent Bridge',
            palette: true,
            slash: { name: 'agy-logout' },
            run: () => void runAgyLogout(),
          },
          {
            id: 'agent-bridge.kiro-login',
            title: 'Kiro: Sign in / Check CLI account',
            description: 'Verify or sign in to Kiro CLI and load kiro-acp models',
            group: 'Agent Bridge',
            palette: true,
            slash: { name: 'kiro-login' },
            run: () => void runKiroLogin(),
          },
          {
            id: 'agent-bridge.kiro-logout',
            title: 'Kiro: Disconnect CLI account',
            description: 'Sign out of kiro-cli and unload kiro-acp models',
            group: 'Agent Bridge',
            palette: true,
            slash: { name: 'kiro-logout' },
            run: () => void runKiroLogout(),
          },
          {
            id: 'agent-bridge.claude-login',
            title: 'Claude Code: Sign in / Check CLI account',
            description: 'Verify or sign in to Claude Code CLI and load claude-acp models',
            group: 'Agent Bridge',
            palette: true,
            slash: { name: 'claude-login' },
            run: () => void runClaudeLogin(),
          },
          {
            id: 'agent-bridge.claude-logout',
            title: 'Claude Code: Disconnect CLI account',
            description: 'Sign out of claude CLI and unload claude-acp models',
            group: 'Agent Bridge',
            palette: true,
            slash: { name: 'claude-logout' },
            run: () => void runClaudeLogout(),
          },
          {
            id: 'agent-bridge.codex-login',
            title: 'Codex: Sign in / Check CLI account',
            description: 'Verify or sign in to Codex CLI (including codex-shim / larp catalog) and load codex-acp models',
            group: 'Agent Bridge',
            palette: true,
            slash: { name: 'codex-login' },
            run: () => void runCodexLogin(),
          },
          {
            id: 'agent-bridge.codex-logout',
            title: 'Codex: Disconnect CLI account',
            description: 'Sign out of codex CLI and unload codex-acp models',
            group: 'Agent Bridge',
            palette: true,
            slash: { name: 'codex-logout' },
            run: () => void runCodexLogout(),
          },
          {
            id: 'agent-bridge.menu',
            title: 'Agent Bridge: Antigravity, Kiro, Claude Code & Codex',
            description: 'Manage Antigravity, Kiro, Claude Code, and Codex models, sign-in, and permissions',
            group: 'Agent Bridge',
            palette: true,
            slash: { name: 'agent-bridge', aliases: ['agy', 'kiro', 'claude', 'codex'] },
            run: () => void openControlPanel(),
          },
        ],
      }))
    },
  }
}

export default createOpenCodeTuiPlugin()
