import { spawn } from 'node:child_process'
import type { Readable } from 'node:stream'

export interface RpcMessage {
  jsonrpc: '2.0'
  id?: number
  method?: string
  params?: unknown
  result?: unknown
  error?: { code: number; message: string }
}

export interface Agent {
  /** Resolves with the agent's reply. A reply that is an error resolves too; read its `error`. */
  request(method: string, params: unknown, timeoutMs: number): Promise<RpcMessage>
  /** Stops the agent and resolves once it has exited. */
  close(): Promise<void>
}

interface Waiting {
  resolve: (message: RpcMessage) => void
  reject: (error: Error) => void
}

/** Calls `onLine` for each line as soon as its newline arrives. */
export function readLines(stream: Readable, onLine: (line: string) => void): void {
  stream.setEncoding('utf8')
  let buffered = ''
  stream.on('data', (chunk: string) => {
    buffered += chunk
    for (let newline = buffered.indexOf('\n'); newline >= 0; newline = buffered.indexOf('\n')) {
      const line = buffered.slice(0, newline).trim()
      buffered = buffered.slice(newline + 1)
      if (line) onLine(line)
    }
  })
}

/** A wait, in seconds a person reads: "30 seconds", "0.3 seconds". */
export function seconds(ms: number): string {
  return `${Math.round(ms / 100) / 10} seconds`
}

/**
 * Starts a program that answers JSON-RPC over stdio, one message per line.
 * Rejects when the program cannot be started.
 */
export function startAgent(program: string, args: readonly string[], options: { cwd: string; env: NodeJS.ProcessEnv }): Promise<Agent> {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { cwd: options.cwd, env: options.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    const waiting = new Map<number, Waiting>()
    let nextId = 1

    const failWaiting = (error: Error) => {
      for (const entry of waiting.values()) entry.reject(error)
      waiting.clear()
    }

    readLines(child.stdout, (line) => {
      let message: RpcMessage | undefined
      try {
        message = JSON.parse(line) as RpcMessage
      } catch {
        // Plain text on stdout is not a reply.
      }
      const id = message?.id
      const entry = id === undefined ? undefined : waiting.get(id)
      if (message && id !== undefined && entry) {
        waiting.delete(id)
        entry.resolve(message)
      }
    })

    child.once('error', (error: NodeJS.ErrnoException) => {
      failWaiting(new Error(`${program} could not be started: ${error.message}`))
      reject(error)
    })
    child.once('exit', (code) => failWaiting(new Error(`${program} exited with code ${code} before answering`)))
    child.once('spawn', () => {
      resolve({
        request(method, params, timeoutMs) {
          return new Promise((resolveRequest, rejectRequest) => {
            const id = nextId++
            const timer = setTimeout(() => {
              waiting.delete(id)
              rejectRequest(new Error(`${method} got no answer within ${seconds(timeoutMs)}`))
            }, timeoutMs)
            waiting.set(id, {
              resolve: (message) => {
                clearTimeout(timer)
                resolveRequest(message)
              },
              reject: (error) => {
                clearTimeout(timer)
                rejectRequest(error)
              },
            })
            child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`, (error) => {
              if (!error) return
              waiting.delete(id)
              clearTimeout(timer)
              rejectRequest(new Error(`${method} could not be sent: ${error.message}`))
            })
          })
        },
        close: async () => {
          if (child.exitCode !== null || child.signalCode !== null) return
          await new Promise<void>((resolve) => {
            child.once('exit', () => resolve())
            child.kill()
          })
        },
      })
    })
  })
}
