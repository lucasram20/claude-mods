import { createAgentBridge, type AgentBridge } from '../../core/bridge.ts'
import { openInBrowser } from '../../core/profile.ts'
import type { ProviderStatus } from '../../core/types.ts'

export interface BridgeAuthStatus {
  antigravity: ProviderStatus
  kiro: ProviderStatus
  claude: ProviderStatus
}

export function createCliBridge(profileDir?: string): AgentBridge {
  return createAgentBridge({
    ...(profileDir ? { antigravity: { profileDir } } : {}),
  })
}

export async function fetchAuthStatus(bridge: AgentBridge): Promise<BridgeAuthStatus> {
  const [antigravity, kiro, claude] = await Promise.all([
    bridge.antigravity.status(),
    bridge.kiro.status(),
    bridge.claude.status(),
  ])
  return { antigravity, kiro, claude }
}

export async function openAuthUrl(url: string): Promise<void> {
  await openInBrowser(url).catch(() => undefined)
}
