import { Router } from 'express'
import { rateLimit } from 'express-rate-limit'
import type { Auth } from '../auth.ts'
import { HttpError } from '../http.ts'
import { findIncident, staffOnly } from '../incidents/service.ts'
import { openWorkspace } from '../workspace-access.ts'
import { fingerprintIncidentText, generateIncidentEmbedding, prepareIncidentEmbeddingText } from './embedding-provider.ts'
import type { IncidentEmbeddingProvider } from './embedding-provider.ts'
import { AiProviderError } from './errors.ts'
import { saveIncidentEmbedding } from './incident-embedding.ts'
import { mockEmbeddingProvider } from './mock-embedding-provider.ts'
import { rankSimilarIncidents, readCurrentEmbedding, readSimilarCandidates } from './similar-incident-service.ts'
import { assertCurrentVersion, lockIncident } from './triage-service.ts'

export type SimilarSearchOptions = {
  embed?: IncidentEmbeddingProvider['embed']
  candidateLimit?: number
}

export function similarIncidentRoutes(auth: Auth, options: SimilarSearchOptions = {}) {
  const router = Router({ mergeParams: true })
  const provider = { ...mockEmbeddingProvider, embed: options.embed ?? mockEmbeddingProvider.embed }
  const candidateLimit = options.candidateLimit ?? Number(process.env.SIMILAR_INCIDENT_CANDIDATE_LIMIT ?? 100)
  if (!Number.isInteger(candidateLimit) || candidateLimit < 5 || candidateLimit > 250) {
    throw new Error('SIMILAR_INCIDENT_CANDIDATE_LIMIT must be an integer between 5 and 250.')
  }
  const inFlight = new Set<string>()
  const throttle = rateLimit({
    windowMs: 60_000, limit: 12, standardHeaders: false, legacyHeaders: false,
    message: { error: 'Too many similar incident searches. Try again later.' },
    async keyGenerator(request, response) {
      const userId = await auth.asUser(request, async (_tx, id) => id)
      response.locals.similarSearchUserId = userId
      return userId
    },
  })

  router.head('/ai/similar', (_request, response) => {
    response.setHeader('Allow', 'GET').sendStatus(405)
  })

  router.get('/ai/similar', (request, _response, next) => {
    if (request.get('X-ResolveIQ-Request') !== '1') throw new HttpError(403, 'This request must come from ResolveIQ.')
    next()
  }, throttle, async (request, response) => {
    const actorId: string = response.locals.similarSearchUserId
    if (inFlight.has(actorId) || inFlight.size >= 4) {
      throw new HttpError(429, 'Similar incident search is busy. Try again shortly.')
    }
    inFlight.add(actorId)

    try {
      const params: { workspaceId?: string; incidentId?: string } = request.params
      const workspaceId = params.workspaceId ?? ''
      const incidentId = params.incidentId ?? ''
      if (Object.keys(request.query).length) throw new HttpError(400, 'Similar incident search does not accept query parameters.')

      const { version, prepared, key, cached } = await auth.asUser(request, async (tx, userId) => {
        const scope = await openWorkspace(tx, userId, workspaceId)
        staffOnly(scope)
        const incident = await findIncident(tx, scope, incidentId)
        const prepared = prepareIncidentEmbeddingText(incident)
        const key = {
          organizationId: scope.organizationId, incidentId: incident.id,
          embeddingModel: provider.model, inputFormatVersion: prepared.inputFormatVersion,
        }
        const cached = await readCurrentEmbedding(tx, key, prepared.sourceTextFingerprint)
        return { version: incident.version, prepared, key, cached }
      })

      // The provider and scoring run outside transactions. Candidate retrieval never holds the source lock.
      const embedding = cached ?? await generateIncidentEmbedding(provider, prepared.text)
      const candidates = await auth.asUser(request, async (tx, userId) => {
        const scope = await openWorkspace(tx, userId, workspaceId)
        staffOnly(scope)
        return readSimilarCandidates(tx, key, candidateLimit)
      })
      const matches = rankSimilarIncidents(candidates, embedding)

      await auth.asUser(request, async (tx, userId, sessionId) => {
        const scope = await openWorkspace(tx, userId, workspaceId)
        const incident = await lockIncident(tx, scope, key.incidentId)
        // Authorization is decided by the fresh membership read while the source and session are locked.
        await auth.lockActiveSession(tx, userId, sessionId)
        staffOnly(await openWorkspace(tx, userId, workspaceId))
        assertCurrentVersion(incident, version)
        if (fingerprintIncidentText(incident) !== prepared.sourceTextFingerprint) {
          throw new HttpError(409, 'The incident text changed. Reload it before searching again.')
        }

        const existing = cached ?? await readCurrentEmbedding(tx, key, prepared.sourceTextFingerprint)
        if (!existing) await saveIncidentEmbedding(tx, key, prepared.sourceTextFingerprint, embedding)
      })
      response.json({ matches })
    } catch (error) {
      if (!(error instanceof AiProviderError)) throw error
      throw new HttpError(error.code === 'INVALID_RESPONSE' ? 502 : 503, error.message)
    } finally {
      inFlight.delete(actorId)
    }
  })

  return router
}
