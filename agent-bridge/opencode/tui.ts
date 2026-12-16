import type { Plugin } from '@opencode/plugin/tui'
import { PERMISSION_MODES, type PermissionMode, type ProviderStatus } from '../core/types.ts'
import { AgentBridgeRpc } from './rpc.ts'

interface StatusResponse {
  antigravity: ProviderStatus
  kiro: ProviderStatus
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
  supervised: 'Auto-allow workspace reads; prompt on writes and shell commands (default)',
  'auto-edits': 'Auto-allow reads and in-workspace edits; prompt on shell commands',
  'full-access': 'Auto-approve one-time grants (Kiro autopilot on; agy allow_once)',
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
            `Isolated profile: ${started.profileDir ?? '~/.agent-bridge/antigravity'}`,
            'Your browser should have opened Google sign-in. If not, open:',
            started.url ?? '',
            '',
            'Paste the authorization code (or full redirect URL) below and press Enter:',
          ].join('\n'),
          placeholder: 'Paste Google authorization code here...',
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
            message: `Signed in! ${finished.modelsCount ?? 0} models added to /models (provider: agy-acp).`,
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

        const choice = await context.ui.dialog.select<string>({
          title: 'Agent Bridge — Antigravity & Kiro ACP',
          placeholder: 'Choose an action...',
          options: [
            {
              title: 'Antigravity: Sign in (isolated profile)',
              value: 'agy-login',
              description: agySummary,
              footer: status.antigravity.profileDir,
            },
            {
              title: 'Kiro: Check / Sign in (kiro-cli)',
              value: 'kiro-login',
              description: kiroSummary,
            },
            {
              title: 'Refresh models in /models',
              value: 'refresh',
              description: 'Re-probe agy acp and kiro-cli and update the OpenCode model picker',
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
              title: `Close warm ACP sessions (${status.sessions.length} active)`,
              value: 'close',
              description: 'Stops running agy / kiro-cli ACP background processes',
            },
          ],
        })

        if (!choice) return
        if (choice === 'agy-login') return runAgyLogin()
        if (choice === 'kiro-login') return runKiroLogin()
        if (choice === 'refresh') {
          const updated = (await rpc().refresh({}, loc())) as StatusResponse
          context.ui.toast.show({
            title: 'Agent Bridge Refreshed',
            message: `agy-acp: ${updated.antigravity.models?.length ?? 0} models · kiro-acp: ${updated.kiro.models?.length ?? 0} models`,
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
            title: 'ACP Sessions Closed',
            message: 'All warm Antigravity and Kiro ACP processes stopped.',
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
            id: 'agent-bridge.kiro-login',
            title: 'Kiro: Sign in / Check CLI account',
            description: 'Verify or sign in to Kiro CLI and load kiro-acp models',
            group: 'Agent Bridge',
            palette: true,
            slash: { name: 'kiro-login' },
            run: () => void runKiroLogin(),
          },
          {
            id: 'agent-bridge.menu',
            title: 'Agent Bridge: Antigravity & Kiro ACP',
            description: 'Manage isolated Antigravity and Kiro ACP models, sign-in, and permissions',
            group: 'Agent Bridge',
            palette: true,
            slash: { name: 'agent-bridge', aliases: ['agy', 'kiro'] },
            run: () => void openControlPanel(),
          },
        ],
      }))
    },
  }
}

export default createOpenCodeTuiPlugin()
