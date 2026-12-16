import { spawn } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** Root folder for agent-bridge state, shared across OpenCode and Pi. */
export function bridgeHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  const custom = env.AGENT_BRIDGE_HOME?.trim()
  return custom || join(homedir(), '.agent-bridge')
}

/**
 * Isolated Antigravity CLI profile directory. Kept completely apart from `~/.gemini`
 * so the user's main terminal `agy` login is never read or modified.
 */
export function antigravityProfileDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(bridgeHomeDir(env), 'antigravity')
}

/**
 * Opens an address in the default browser without invoking a shell, so query
 * characters (`&`, `?`, `=`) are never interpreted as shell syntax.
 */
export function openInBrowser(url: string): Promise<void> {
  return new Promise((resolve) => {
    const [program, ...args] =
      process.platform === 'win32'
        ? ['rundll32', 'url.dll,FileProtocolHandler', url]
        : [process.platform === 'darwin' ? 'open' : 'xdg-open', url]
    const child = spawn(program, args, { stdio: 'ignore', detached: true, windowsHide: true })
    // Opening the browser is a convenience; callers still display the URL directly.
    child.once('error', () => resolve())
    child.once('spawn', () => {
      child.unref()
      resolve()
    })
  })
}
