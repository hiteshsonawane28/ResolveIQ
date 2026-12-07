import { PrismaClient } from '@prisma/client'
import { createApp } from './app.ts'

const port = Number(process.env.PORT ?? 3001)
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error('PORT must be an integer between 1 and 65535')
}

const db = new PrismaClient()
const app = createApp(db, process.env.JWT_SECRET ?? '', process.env.NODE_ENV === 'production')
app.listen(port, '127.0.0.1', error => {
  if (error) throw error
  console.log(`ResolveIQ API listening on http://127.0.0.1:${port}`)
})
