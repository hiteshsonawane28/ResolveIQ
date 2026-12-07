import { PrismaClient } from '@prisma/client'
import { createApp } from './app.ts'
import { readTriageRuntime } from './ai/triage-runtime.ts'
import type { AiTriageRuntime } from './ai/triage-runtime.ts'
import { AiProviderError } from './ai/errors.ts'

const port = Number(process.env.PORT ?? 3001)
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error('PORT must be an integer between 1 and 65535')
}

let ai: AiTriageRuntime | null = null
try {
  ai = readTriageRuntime()
} catch (error) {
  if (!(error instanceof AiProviderError)) throw error
  console.warn('AI provider disabled because its configuration is invalid.')
}

const db = new PrismaClient()
const app = createApp(db, process.env.JWT_SECRET ?? '', process.env.NODE_ENV === 'production', ai)
app.listen(port, '127.0.0.1', error => {
  if (error) throw error
  console.log(`ResolveIQ API listening on http://127.0.0.1:${port}`)
})
