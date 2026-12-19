import { createServer } from 'node:http'
import { PrismaClient } from '@prisma/client'
import { startReplayMaintenance } from './origin-replay.ts'
import { createApp } from './app.ts'
import { readTriageRuntime } from './ai/triage-runtime.ts'
import type { AiTriageRuntime } from './ai/triage-runtime.ts'
import { AiProviderError } from './ai/errors.ts'
import { createShutdown, readListenOptions } from './server-lifecycle.ts'
import { validateRuntimeDatabaseUrl } from './db/runtime-url.ts'

validateRuntimeDatabaseUrl(process.env)
const { host, port } = readListenOptions(process.env)

let ai: AiTriageRuntime | null = null
try {
  ai = readTriageRuntime()
} catch (error) {
  if (!(error instanceof AiProviderError)) throw error
  console.warn('AI provider disabled because its configuration is invalid.')
}

const db = new PrismaClient()
// Only derive a probe connection from a URL that passed the hosted target guard.
let readinessDb = db
if (process.env.NODE_ENV === 'production' || process.env.RESOLVEIQ_HOSTED_RUNTIME === '1') {
  const probeUrl = new URL(process.env.DATABASE_URL!)
  probeUrl.searchParams.set('connection_limit', '1')
  probeUrl.searchParams.set('connect_timeout', '2')
  probeUrl.searchParams.set('pool_timeout', '1')
  probeUrl.searchParams.set('socket_timeout', '2')
  readinessDb = new PrismaClient({ datasourceUrl: probeUrl.href })
}
const app = createApp(db, process.env.JWT_SECRET ?? '', process.env.NODE_ENV === 'production', ai,
  undefined, undefined, readinessDb)
const server = createServer(app)
const stopMaintenance = process.env.RESOLVEIQ_ORIGIN_KEY ? startReplayMaintenance(db) : undefined
const shutdown = createShutdown(server, async () => {
  await Promise.all([...new Set([db, readinessDb])].map(client => client.$disconnect()))
}, { stopMaintenance })
process.on('SIGTERM', () => shutdown())
process.on('SIGINT', () => shutdown())
server.on('error', (error: NodeJS.ErrnoException) => {
  console.error('ResolveIQ HTTP server failed:', error.code ?? error.name)
  shutdown(1)
})
server.listen(port, host, () => {
  const urlHost = host.includes(':') ? `[${host}]` : host
  console.log(`ResolveIQ API listening on http://${urlHost}:${port}`)
})
