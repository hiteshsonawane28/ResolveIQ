import type { Server } from 'node:http'
import { isIP } from 'node:net'

export function readListenOptions(env: NodeJS.ProcessEnv) {
  const host = env.HOST?.trim() ?? '127.0.0.1'
  const rawPort = env.PORT ?? '3001'
  const port = Number(rawPort)
  if (!/^\d+$/.test(rawPort) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('PORT must be an integer between 1 and 65535')
  }
  if (!isIP(host) && !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i.test(host)) {
    throw new Error('HOST must be an IP address or hostname')
  }
  return { host, port }
}

type ShutdownOptions = {
  stopMaintenance?: () => Promise<void>
  drainTimeoutMs?: number
  shutdownTimeoutMs?: number
  exit?: (code: number) => void
}

export function createShutdown(
  server: Pick<Server, 'prependListener' | 'close' | 'closeIdleConnections' | 'closeAllConnections'>,
  disconnect: () => Promise<void>,
  { stopMaintenance, drainTimeoutMs = 20_000, shutdownTimeoutMs = 25_000, exit = process.exit }: ShutdownOptions = {},
) {
  let shuttingDown = false

  server.prependListener('request', (_request, response) => {
    response.once('finish', () => {
      // server.close() reaps idle sockets at the start of the drain. A
      // keep-alive socket can become idle later, once its response finishes.
      if (shuttingDown) server.closeIdleConnections()
    })
  })

  return function shutdown(initialExitCode = 0) {
    if (shuttingDown) return
    shuttingDown = true
    let exitCode = initialExitCode
    let finished = false
    // Stop scheduling synchronously and observe failures even while HTTP drains.
    const maintenance = (async () => {
      try {
        await stopMaintenance?.()
      } catch {
        exitCode = 1
        console.error('Replay maintenance could not stop cleanly.')
      }
    })()

    const drainTimer = setTimeout(() => {
      exitCode = 1
      console.warn('HTTP shutdown deadline reached. Closing remaining connections.')
      server.closeAllConnections()
    }, drainTimeoutMs)

    const shutdownTimer = setTimeout(() => {
      console.error('API shutdown deadline reached.')
      finish(1)
    }, shutdownTimeoutMs)

    function finish(code: number) {
      if (finished) return
      finished = true
      clearTimeout(drainTimer)
      clearTimeout(shutdownTimer)
      exit(code)
    }

    void (async () => {
      try {
        await new Promise<void>((resolve, reject) => {
          server.close((error?: NodeJS.ErrnoException) => {
            if (error && error.code !== 'ERR_SERVER_NOT_RUNNING') reject(error)
            else resolve()
          })
        })
      } catch {
        exitCode = 1
        console.error('HTTP server could not close cleanly.')
      } finally {
        clearTimeout(drainTimer)
      }

      await maintenance
      if (finished) return
      try {
        await disconnect()
      } catch {
        exitCode = 1
        console.error('Database client could not disconnect cleanly.')
      }
      finish(exitCode)
    })()
  }
}
