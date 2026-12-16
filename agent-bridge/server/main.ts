import { createAntigravity, defaultProfileDir } from './antigravity.ts'
import { serve, SERVER } from './index.ts'

const antigravity = createAntigravity({
  profileDir: defaultProfileDir(),
  // The name agy gets for the client it talks to. It is shown as it is: nothing here poses as an editor.
  clientInfo: { name: 'claude-mods-agent-bridge', version: SERVER.version },
})

serve(process.stdin, process.stdout, antigravity)

// A sign-in that is still waiting for a code ends with the session.
const stop = () => {
  antigravity.reset()
  process.exit(0)
}
process.stdin.once('end', stop)
process.once('SIGINT', stop)
process.once('SIGTERM', stop)
