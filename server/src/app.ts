import { Prisma } from '@prisma/client'
import type { PrismaClient } from '@prisma/client'
import express from 'express'
import type { ErrorRequestHandler } from 'express'
import { admitOrigin, authenticateOrigin, bodyLimit, originKeys, verifyBody } from './origin.ts'
import { reserveNonce } from './origin-replay.ts'
import { createAuth } from './auth.ts'
import { embeddingBackfillRoutes } from './ai/embedding-backfill-routes.ts'
import type { EmbeddingBackfillOptions } from './ai/embedding-backfill-routes.ts'
import { similarIncidentRoutes } from './ai/similar-incident-routes.ts'
import type { SimilarSearchOptions } from './ai/similar-incident-routes.ts'
import { triageRoutes } from './ai/triage-routes.ts'
import type { AiTriageRuntime } from './ai/triage-runtime.ts'
import { HttpError } from './http.ts'
import { incidentRoutes } from './incidents/routes.ts'
import { workspaceRoutes } from './workspaces.ts'

export function createApp(
  db: PrismaClient, secret: string, secureCookies: boolean, ai: AiTriageRuntime | null = null,
  similarSearch?: SimilarSearchOptions, embeddingBackfill?: EmbeddingBackfillOptions,
  readinessDb: PrismaClient = db,
) {
  const app = express()
  const keys = originKeys(process.env)
  // Proxy chains never establish identity. Only the authenticated envelope can do that.
  app.set('trust proxy', false)
  app.disable('x-powered-by')
  if (keys.length) {
    app.use(authenticateOrigin(keys))
    app.use(express.json({ limit: bodyLimit, inflate: false, verify: verifyBody }))
    app.use(admitOrigin((nonce, time) => reserveNonce(db, nonce, time)))
  }
  app.get('/api/health', (_request, response) => {
    response.json({ service: 'resolveiq-api', status: 'ok' })
  })

  app.use('/api', (request, response, next) => {
    response.setHeader('Cache-Control', 'no-store')
    // Browsers require a successful CORS preflight to send this header cross-origin.
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method) && request.get('X-ResolveIQ-Request') !== '1') {
      throw new HttpError(403, 'This request must come from ResolveIQ.')
    }
    next()
  })
  // Share one HTTP decision. Allow one replacement while a timed-out operation drains.
  let pendingProbe: Promise<boolean> | undefined
  let outstanding = 0
  async function checkDatabase() {
    if (outstanding >= 2) return false
    outstanding++
    try {
      return await readinessDb.$transaction(async tx => {
        await tx.$executeRaw`SET LOCAL statement_timeout = '1000ms'`
        const rows = await tx.$queryRaw<{ ready: boolean }[]>`
          SELECT current_user = 'resolveiq_app'
            AND has_table_privilege('public.incidents', 'SELECT')
            AND has_table_privilege('public.sessions', 'SELECT') AS ready
        `
        return rows[0]?.ready === true
      }, { maxWait: 700, timeout: 1800 })
    } catch {
      return false
    } finally {
      outstanding--
    }
  }

  function probe() {
    const deadline = performance.now() + 3000
    let timer: NodeJS.Timeout
    const timeout = new Promise<boolean>(resolve => {
      timer = setTimeout(() => resolve(false), 3000)
    })
    return Promise.race([checkDatabase(), timeout])
      .then(ready => ready && performance.now() < deadline)
      .finally(() => {
        clearTimeout(timer)
        pendingProbe = undefined
      })
  }

  app.get('/api/ready', async (_request, response) => {
    pendingProbe ??= probe()
    const ready = await pendingProbe
    response.status(ready ? 200 : 503).json({ status: ready ? 'ready' : 'unavailable' })
  })
  if (!keys.length) app.use('/api', express.json({ limit: '16kb' }))
  const auth = createAuth(db, secret, secureCookies || keys.length > 0)
  app.use('/api/auth', auth.router)
  app.use('/api/workspaces/:workspaceId', incidentRoutes(auth))
  app.use('/api/workspaces/:workspaceId', embeddingBackfillRoutes(auth, secret, embeddingBackfill))
  app.use('/api/workspaces/:workspaceId/incidents/:incidentId', triageRoutes(auth, ai))
  app.use('/api/workspaces/:workspaceId/incidents/:incidentId', similarIncidentRoutes(auth, similarSearch))
  app.use('/api/workspaces', workspaceRoutes(auth))

  const handleError: ErrorRequestHandler = (error, _request, response, next) => {
    if (response.headersSent) return next(error)
    if (error instanceof HttpError) {
      response.status(error.status).json({ error: error.message })
    } else if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      response.status(409).json({ error: 'This account or membership already exists.' })
    } else if (error?.type === 'entity.verify.failed') {
      response.status(403).json({ error: 'Forbidden.' })
    } else if (error?.type === 'entity.parse.failed' || error?.type === 'entity.too.large') {
      response.status(error.status).json({ error: 'Invalid request body.' })
    } else {
      console.error('ResolveIQ request failed:', error instanceof Error ? error.name : 'Unknown error')
      response.status(500).json({ error: 'Could not complete the request.' })
    }
  }
  app.use(handleError)
  return app
}
