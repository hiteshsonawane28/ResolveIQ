import { createServer } from 'node:http'
import { PrismaClient } from '@prisma/client'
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
const app = createApp(db, process.env.JWT_SECRET ?? '', process.env.NODE_ENV === 'production', ai)
const server = createServer(app)
const shutdown = createShutdown(server, () => db.$disconnect())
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
