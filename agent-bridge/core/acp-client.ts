import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import type { Readable } from 'node:stream'

export interface JsonRpcError {
  code: number
  message: string
  data?: unknown
}

export interface JsonRpcMessage {
  jsonrpc: '2.0'
  id?: number | string
  method?: string
  params?: unknown
  result?: unknown
  error?: JsonRpcError
}

export interface AcpClientOptions {
  cwd: string
  env: NodeJS.ProcessEnv
  onNotification?: (method: string, params: unknown) => void
  onRequest?: (method: string, params: unknown) => Promise<unknown>
  onStderrLine?: (line: string) => void
}

export interface AcpRequestOptions {
  /** Resets the timeout whenever any agent notification or request arrives (inactivity stall timeout). */
  resetOnActivity?: boolean
  /** Hard upper bound when `resetOnActivity` is true (defaults to 4x timeoutMs or 2 hours). */
  maxTotalMs?: number
}

export interface AcpClient {
  /** Sends a JSON-RPC request and resolves with the raw reply (including JSON-RPC errors). */
  request(method: string, params: unknown, timeoutMs: number, options?: AcpRequestOptions): Promise<JsonRpcMessage>
  /** Resets active inactivity-tracked request timers (called when agent activity arrives). */
  touchActivity(): void
  /** Sends a JSON-RPC notification without expecting a reply. */
  notify(method: string, params: unknown): Promise<void>
  /** True once the underlying process has exited. */
  isClosed(): boolean
  /** Recent stderr output for diagnostics. */
  recentStderr(): readonly string[]
  /** Stops the child process and resolves once it has exited. */
  close(): Promise<void>
}

interface PendingRequest {
  resolve: (message: JsonRpcMessage) => void
  reject: (error: Error) => void
  touch?: () => void
}

const MAX_STDERR_LINES = 40
const CLOSE_GRACE_MS = 2_000

/** Calls `onLine` for each newline-delimited line as soon as it arrives. */
export function readLines(stream: Readable, onLine: (line: string) => void): void {
  stream.setEncoding('utf8')
  let buffered = ''
  stream.on('data', (chunk: string) => {
    buffered += chunk
    for (let newline = buffered.indexOf('\n'); newline >= 0; newline = buffered.indexOf('\n')) {
      const line = buffered.slice(0, newline).replace(/\r$/, '').trim()
      buffered = buffered.slice(newline + 1)
      if (line) onLine(line)
    }
  })
  stream.on('end', () => {
    const rest = buffered.replace(/\r$/, '').trim()
    buffered = ''
    if (rest) onLine(rest)
  })
}

/** Human-readable duration: "30 seconds", "0.3 seconds". */
export function formatSeconds(ms: number): string {
  return `${Math.round(ms / 100) / 10} seconds`
}

/** Stops a child process and waits for exit so Windows file handles release before cleanup. */
export function terminateChild(child: ChildProcessWithoutNullStreams, graceMs: number = CLOSE_GRACE_MS): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
  return new Promise((resolve) => {
    let settled = false
    const done = () => {
      if (settled) return
      settled = true
      clearTimeout(forceTimer)
      clearTimeout(finalTimer)
      resolve()
    }
    child.once('exit', done)
    child.once('close', done)
    try {
      child.stdin.end()
    } catch {
      // Stdin may already be closed.
    }
    try {
      child.kill()
    } catch {
      done()
      return
    }
    const forceTimer = setTimeout(() => {
      if (settled) return
      if (process.platform === 'win32' && child.pid !== undefined) {
        const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
          stdio: 'ignore',
          windowsHide: true,
        })
        killer.once('error', () => undefined)
      } else {
        try {
          child.kill('SIGKILL')
        } catch {
          // Process may have exited between checks.
        }
      }
    }, Math.min(500, graceMs))
    forceTimer.unref()
    const finalTimer = setTimeout(done, graceMs)
    finalTimer.unref()
  })
}

/**
 * Starts a bidirectional JSON-RPC 2.0 ACP agent over stdio.
 * Supports client requests, client notifications, agent notifications (`session/update`),
 * and agent requests (`session/request_permission`).
 */
export function startAcpClient(
  program: string,
  args: readonly string[],
  options: AcpClientOptions,
): Promise<AcpClient> {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    child.stdin.on('error', () => undefined)

    const waiting = new Map<number, PendingRequest>()
    const stderrLines: string[] = []
    let nextId = 1
    let closed = false

    const writeJson = (payload: unknown): Promise<void> =>
      new Promise((resolveWrite, rejectWrite) => {
        if (closed || child.stdin.destroyed) {
          rejectWrite(new Error(`${program} stdin is closed`))
          return
        }
        child.stdin.write(`${JSON.stringify(payload)}\n`, (error) => {
          if (error) rejectWrite(error)
          else resolveWrite()
        })
      })

    const failWaiting = (error: Error) => {
      for (const entry of waiting.values()) entry.reject(error)
      waiting.clear()
    }

    const touchActivity = () => {
      for (const entry of waiting.values()) entry.touch?.()
    }

    readLines(child.stderr, (line) => {
      stderrLines.push(line)
      if (stderrLines.length > MAX_STDERR_LINES) stderrLines.shift()
      options.onStderrLine?.(line)
    })

    readLines(child.stdout, (line) => {
      let message: JsonRpcMessage | undefined
      try {
        message = JSON.parse(line) as JsonRpcMessage
      } catch {
        // Non-JSON status lines on stdout are not JSON-RPC messages.
        return
      }
      if (!message || typeof message !== 'object') return

      // Reply to a request we sent.
      if (message.id !== undefined && message.method === undefined) {
        const numericId = typeof message.id === 'number' ? message.id : Number(message.id)
        const entry = waiting.get(numericId)
        if (entry) {
          waiting.delete(numericId)
          entry.resolve(message)
        }
        return
      }

      // Request from the agent to the client (for example, `session/request_permission`).
      if (message.id !== undefined && typeof message.method === 'string') {
        touchActivity()
        const requestId = message.id
        const method = message.method
        const handler = options.onRequest
        if (!handler) {
          void writeJson({
            jsonrpc: '2.0',
            id: requestId,
            error: { code: -32601, message: `Client does not implement ${method}` },
          }).catch(() => undefined)
          return
        }
        handler(method, message.params).then(
          (result) => {
            touchActivity()
            void writeJson({ jsonrpc: '2.0', id: requestId, result }).catch(() => undefined)
          },
          (error: unknown) => {
            const rpcCode =
              typeof error === 'object' && error !== null && typeof (error as { code?: unknown }).code === 'number'
                ? (error as { code: number }).code
                : -32603
            void writeJson({
              jsonrpc: '2.0',
              id: requestId,
              error: { code: rpcCode, message: error instanceof Error ? error.message : String(error) },
            }).catch(() => undefined)
          },
        )
        return
      }

      // Notification from the agent (for example, `session/update`).
      if (typeof message.method === 'string') {
        touchActivity()
        options.onNotification?.(message.method, message.params)
      }
    })

    child.once('error', (error: NodeJS.ErrnoException) => {
      closed = true
      failWaiting(new Error(`${program} could not be started: ${error.message}`))
      reject(error)
    })

    child.once('exit', (code, signal) => {
      closed = true
      const detail = signal ? `signal ${signal}` : `code ${String(code)}`
      const tail = stderrLines.at(-1)
      const suffix = tail ? ` (${tail})` : ''
      failWaiting(new Error(`${program} exited with ${detail} before answering${suffix}`))
    })

    child.once('spawn', () => {
      resolve({
        request(method, params, timeoutMs, requestOptions) {
          if (closed) {
            return Promise.reject(new Error(`${program} is already closed`))
          }
          return new Promise((resolveRequest, rejectRequest) => {
            const id = nextId++
            let timer: NodeJS.Timeout | undefined
            let maxTimer: NodeJS.Timeout | undefined

            const clearAllTimers = () => {
              if (timer) {
                clearTimeout(timer)
                timer = undefined
              }
              if (maxTimer) {
                clearTimeout(maxTimer)
                maxTimer = undefined
              }
            }

            const armIdleTimer = () => {
              if (timer) clearTimeout(timer)
              timer = setTimeout(() => {
                waiting.delete(id)
                clearAllTimers()
                rejectRequest(
                  new Error(
                    requestOptions?.resetOnActivity
                      ? `${method} received no activity for ${formatSeconds(timeoutMs)}`
                      : `${method} got no answer within ${formatSeconds(timeoutMs)}`,
                  ),
                )
              }, timeoutMs)
              timer.unref()
            }

            armIdleTimer()
            if (requestOptions?.resetOnActivity) {
              const hardCap = requestOptions.maxTotalMs ?? Math.max(timeoutMs * 4, 2 * 60 * 60_000)
              maxTimer = setTimeout(() => {
                waiting.delete(id)
                clearAllTimers()
                rejectRequest(new Error(`${method} exceeded maximum duration of ${formatSeconds(hardCap)}`))
              }, hardCap)
              maxTimer.unref()
            }

            waiting.set(id, {
              resolve: (message) => {
                clearAllTimers()
                resolveRequest(message)
              },
              reject: (error) => {
                clearAllTimers()
                rejectRequest(error)
              },
              ...(requestOptions?.resetOnActivity ? { touch: armIdleTimer } : {}),
            })
            void writeJson({ jsonrpc: '2.0', id, method, params }).catch((error: unknown) => {
              waiting.delete(id)
              clearAllTimers()
              const reason = error instanceof Error ? error.message : String(error)
              rejectRequest(new Error(`${method} could not be sent: ${reason}`))
            })
          })
        },
        touchActivity,
        notify(method, params) {
          return writeJson({ jsonrpc: '2.0', method, params })
        },
        isClosed: () => closed,
        recentStderr: () => [...stderrLines],
        close: () => terminateChild(child),
      })
    })
  })
}
