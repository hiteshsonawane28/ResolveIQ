import { Prisma } from '@prisma/client'
import type { PrismaClient } from '@prisma/client'
import express from 'express'
import type { ErrorRequestHandler } from 'express'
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
) {
  const app = express()
  app.disable('x-powered-by')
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
  app.use('/api', express.json({ limit: '16kb' }))
  const auth = createAuth(db, secret, secureCookies)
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
