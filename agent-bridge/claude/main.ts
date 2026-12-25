import { BRIDGE_VERSION, createAgentBridge } from '../core/bridge.ts'
import { serve } from './index.ts'

const bridge = createAgentBridge({
  clientInfo: { name: 'claude-mods-agent-bridge', version: BRIDGE_VERSION },
})

serve(process.stdin, process.stdout, bridge)

const stop = () => {
  void bridge.closeAll().finally(() => process.exit(0))
}
process.stdin.once('end', stop)
process.once('SIGINT', stop)
process.once('SIGTERM', stop)
