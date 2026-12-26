import { ensureCodexDaemons } from '../codex/ensure.ts'
import { startCodexAcpBridgeServer, type RunningCodexAcpBridgeServer } from '../codex/server.ts'
import { BRIDGE_VERSION, createAgentBridge } from '../core/bridge.ts'
import { serve } from './index.ts'

const bridge = createAgentBridge({
  clientInfo: { name: 'claude-mods-agent-bridge', version: BRIDGE_VERSION },
})

serve(process.stdin, process.stdout, bridge)

let inProcessCodexServer: RunningCodexAcpBridgeServer | undefined
if (process.argv.includes('--ensure-codex-bridge')) {
  // Launched by Codex's `[mcp_servers.agent-bridge]`: ensure codex-shim (8765) and the
  // loopback ACP server (18765) are alive without delaying MCP stdio initialization.
  void ensureCodexDaemons()
    .then(async ({ bridgeOk }) => {
      if (!bridgeOk) {
        inProcessCodexServer = await startCodexAcpBridgeServer(bridge).catch(() => undefined)
      }
    })
    .catch(() => undefined)
}

const stop = () => {
  void Promise.all([inProcessCodexServer?.close().catch(() => undefined), bridge.closeAll()]).finally(() =>
    process.exit(0),
  )
}
process.stdin.once('end', stop)
process.once('SIGINT', stop)
process.once('SIGTERM', stop)
