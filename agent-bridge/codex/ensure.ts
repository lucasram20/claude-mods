// Lightweight, zero-dependency daemon ensurer for Codex MCP auto-start (`--ensure-codex-bridge`)
// and `agent-bridge --codex-bridge ensure`.
// Ensures BOTH Agent Bridge's loopback ACP server (127.0.0.1:18765) and `codex-shim` (127.0.0.1:8765)
// are running so Codex never stalls on "Reconnecting... Connection failed: error sending request".
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEFAULT_CODEX_BRIDGE_HOST, DEFAULT_CODEX_BRIDGE_PORT } from './server.ts'

const CODEX_SHIM_HOST = '127.0.0.1'
const CODEX_SHIM_PORT = Number.parseInt(process.env.CODEX_SHIM_PORT ?? '8765', 10) || 8765
const BRIDGE_HOST = process.env.AGENT_BRIDGE_CODEX_HOST ?? DEFAULT_CODEX_BRIDGE_HOST
const BRIDGE_PORT =
  Number.parseInt(process.env.AGENT_BRIDGE_CODEX_PORT ?? String(DEFAULT_CODEX_BRIDGE_PORT), 10) ||
  DEFAULT_CODEX_BRIDGE_PORT

export async function isHttpHealthy(url: string, timeoutMs = 600): Promise<boolean> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  timer.unref()
  try {
    const res = await fetch(url, {
      headers: { Connection: 'close' },
      signal: controller.signal,
    })
    const ok = res.ok
    await res.body?.cancel().catch(() => undefined)
    return ok
  } catch {
    return false
  } finally {
    clearTimeout(timer)
  }
}

async function waitForHealth(url: string, maxWaitMs: number): Promise<boolean> {
  const deadline = Date.now() + maxWaitMs
  while (Date.now() < deadline) {
    if (await isHttpHealthy(url, 400)) return true
    await new Promise((r) => setTimeout(r, 150))
  }
  return false
}

function spawnDetached(command: string, args: readonly string[]): Promise<boolean> {
  return new Promise((resolveSpawn) => {
    const tryOnce = (program: string, argv: readonly string[], allowWinFallback: boolean) => {
      try {
        const child = spawn(program, argv, {
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
        })
        child.once('spawn', () => {
          child.unref()
          resolveSpawn(true)
        })
        child.once('error', (error: NodeJS.ErrnoException) => {
          if (allowWinFallback && error.code === 'ENOENT' && process.platform === 'win32') {
            tryOnce('cmd.exe', ['/d', '/s', '/c', `${command}.cmd`, ...args], false)
            return
          }
          resolveSpawn(false)
        })
      } catch {
        resolveSpawn(false)
      }
    }
    tryOnce(command, args, true)
  })
}

async function ensureBridge(runtimeDir?: string): Promise<boolean> {
  const healthUrl = `http://${BRIDGE_HOST}:${BRIDGE_PORT}/health`
  if (await isHttpHealthy(healthUrl)) return true
  const here = dirname(fileURLToPath(import.meta.url))
  const bridgeHome = process.env.AGENT_BRIDGE_HOME?.trim()
    ? resolve(process.env.AGENT_BRIDGE_HOME.trim())
    : join(homedir(), '.agent-bridge')
  const candidates = [
    ...(runtimeDir ? [join(runtimeDir, 'codex', 'main.ts')] : []),
    join(here, 'main.ts'),
    join(bridgeHome, 'runtime', 'codex', 'main.ts'),
  ]
  const mainEntry = candidates.find((p) => existsSync(p))
  if (!mainEntry) return false
  const pidPath = join(bridgeHome, 'codex-bridge.pid')
  await spawnDetached(process.execPath, [
    mainEntry,
    '--host',
    BRIDGE_HOST,
    '--port',
    String(BRIDGE_PORT),
    '--pid-file',
    pidPath,
  ])
  return waitForHealth(healthUrl, 3_500)
}

async function ensureCodexShim(): Promise<boolean> {
  const healthUrl = `http://${CODEX_SHIM_HOST}:${CODEX_SHIM_PORT}/health`
  if (await isHttpHealthy(healthUrl)) return true
  // `codex-shim` argparse places `--port` before the `start` subcommand.
  await spawnDetached('codex-shim', ['--port', String(CODEX_SHIM_PORT), 'start'])
  return waitForHealth(healthUrl, 5_000)
}

export async function ensureCodexDaemons(runtimeDir?: string): Promise<{ bridgeOk: boolean; shimOk: boolean }> {
  const [bridgeOk, shimOk] = await Promise.all([ensureBridge(runtimeDir), ensureCodexShim()])
  return { bridgeOk, shimOk }
}

const isDirectRun =
  typeof process.argv[1] === 'string' &&
  resolve(process.argv[1]).toLowerCase() === resolve(fileURLToPath(import.meta.url)).toLowerCase()

if (isDirectRun) {
  const verbose = process.argv.includes('--verbose')
  ensureCodexDaemons()
    .then(({ bridgeOk, shimOk }) => {
      if (verbose) {
        process.stdout.write(
          `codex-shim (${CODEX_SHIM_HOST}:${CODEX_SHIM_PORT}): ${shimOk ? 'running' : 'stopped'}\n` +
            `agent-bridge (${BRIDGE_HOST}:${BRIDGE_PORT}): ${bridgeOk ? 'running' : 'stopped'}\n`,
        )
      }
      process.exit(0)
    })
    .catch(() => {
      process.exit(0)
    })
}
