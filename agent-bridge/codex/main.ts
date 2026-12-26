import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { BRIDGE_VERSION, createAgentBridge } from '../core/bridge.ts'
import { bridgeHomeDir } from '../core/profile.ts'
import {
  DEFAULT_CODEX_BRIDGE_HOST,
  DEFAULT_CODEX_BRIDGE_PORT,
  startCodexAcpBridgeServer,
} from './server.ts'

function readArg(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag)
  return idx >= 0 && idx + 1 < process.argv.length ? process.argv[idx + 1] : undefined
}

const host = readArg('--host') ?? process.env.AGENT_BRIDGE_CODEX_HOST ?? DEFAULT_CODEX_BRIDGE_HOST
const rawPort = readArg('--port') ?? process.env.AGENT_BRIDGE_CODEX_PORT
const port = rawPort ? Number.parseInt(rawPort, 10) : DEFAULT_CODEX_BRIDGE_PORT
const pidFile = readArg('--pid-file') ?? join(bridgeHomeDir(), 'codex-bridge.pid')

const bridge = createAgentBridge({
  clientInfo: { name: 'claude-mods-agent-bridge', version: BRIDGE_VERSION },
})

const running = await startCodexAcpBridgeServer(bridge, {
  host,
  port: Number.isFinite(port) && port >= 0 ? port : DEFAULT_CODEX_BRIDGE_PORT,
})

try {
  mkdirSync(dirname(pidFile), { recursive: true })
  writeFileSync(pidFile, `${process.pid}\n`, 'utf8')
} catch {
  // Non-fatal if PID file cannot be written.
}

process.stdout.write(`agent-bridge codex server listening on ${running.baseUrl} (pid ${process.pid})\n`)

let closing = false
const shutdown = () => {
  if (closing) return
  closing = true
  try {
    rmSync(pidFile, { force: true })
  } catch {
    // Ignore PID cleanup failures.
  }
  void running.close().finally(() => process.exit(0))
}

process.once('SIGINT', shutdown)
process.once('SIGTERM', shutdown)
