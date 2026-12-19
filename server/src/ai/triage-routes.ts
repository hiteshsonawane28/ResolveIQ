import type { Incident, Prisma } from '@prisma/client'
import { Router } from 'express'
import type { Request } from 'express'
import type { Auth } from '../auth.ts'
import { HttpError } from '../http.ts'
import { findIncident, staffOnly } from '../incidents/service.ts'
import type { IncidentScope } from '../incidents/service.ts'
import { openWorkspace } from '../workspace-access.ts'
import { validateRecommendation } from './contracts.ts'
import { AiProviderError } from './errors.ts'
import { approvalOptions, approvedSummary, generationBudget } from './triage-approval.ts'
import { triageFingerprint } from './triage-runtime.ts'
import type { AiTriageRuntime } from './triage-runtime.ts'
import {
  assertCurrentVersion, generateBody, leanIncidentInput, lockIncident, readRecommendations, reviewBody, reviewRecommendation,
} from './triage-service.ts'

const promptVersion = 'triage-v1'

export function triageRoutes(auth: Auth, runtime: AiTriageRuntime | null) {
  const router = Router({ mergeParams: true })
  const consumeBudget = generationBudget()
  const generating = new Set<string>()

  function asStaff<T>(request: Request, work: (tx: Prisma.TransactionClient, scope: IncidentScope, incident: Incident) => Promise<T>) {
    return auth.asUser(request, async (tx, userId) => {
      const scope = await openWorkspace(tx, userId, String(request.params.workspaceId ?? ''))
      staffOnly(scope)
      const incident = await findIncident(tx, scope, String(request.params.incidentId ?? ''))
      return work(tx, scope, incident)
    })
  }

  function availability(incident: Incident) {
    if (!runtime) return 'disabled'
    if (runtime.requiresSummary) return 'approval_required'
    return runtime.allowsInput(incident.organizationId, incident.id, triageFingerprint(leanIncidentInput(incident)))
      ? 'available' : 'approval_required'
  }

  function options(scope: IncidentScope, incident: Incident) {
    return {
      availability: availability(incident),
      approval: runtime?.requiresSummary ? approvalOptions(scope, incident) : null,
    }
  }

  async function withGeneration<T>(workspace: string, limited: boolean, work: () => Promise<T>) {
    if (generating.has(workspace) || generating.size >= 4) {
      throw new HttpError(429, 'AI recommendation generation is busy. Try again shortly.')
    }
    if (limited) consumeBudget(workspace)
    generating.add(workspace)
    try {
      return await work()
    } catch (error) {
      if (!(error instanceof AiProviderError)) throw error
      const status = error.code === 'TIMEOUT' ? 504
        : error.code === 'RATE_LIMITED' || error.code === 'QUOTA_EXHAUSTED' ? 429
        : error.code === 'INVALID_RESPONSE' ? 502 : 503
      throw new HttpError(status, new AiProviderError(error.code).message)
    } finally {
      generating.delete(workspace)
    }
  }

  router.post('/ai/resolution-draft', async (request, response) => {
    response.set('Cache-Control', 'private, no-store')
    const snapshot = await asStaff(request, async (_tx, scope, incident) => {
      if (!runtime?.requiresSummary) throw new HttpError(503, 'Gemini drafts are unavailable.')
      const parsed = generateBody.safeParse(request.body)
      if (!parsed.success) throw new HttpError(400, 'Invalid draft request.')
      assertCurrentVersion(incident, parsed.data.version)
      const input = approvedSummary(scope, incident, parsed.data.approval, 'resolution')
      return { input, incident, userId: scope.userId }
    })
    if (!runtime) throw new HttpError(503, 'Gemini drafts are unavailable.')
    const draft = await withGeneration(snapshot.incident.organizationId, true, async () => {
      const result = validateRecommendation('resolution', await runtime.provider.generate('resolution', snapshot.input))
      if (result.similarIncidentIds.length) throw new AiProviderError('INVALID_RESPONSE')
      // Re-read the session, membership and incident after the external request.
      await asStaff(request, async (_tx, scope, current) => {
        if (scope.role !== 'ADMIN' || scope.userId !== snapshot.userId ||
            scope.organizationId !== snapshot.incident.organizationId || current.id !== snapshot.incident.id) {
          throw new HttpError(403, 'Admin access required.')
        }
        assertCurrentVersion(current, snapshot.incident.version)
      })
      const { troubleshootingSteps, possibleRootCause, recommendedResolution, safetyWarnings } = result
      return { troubleshootingSteps, possibleRootCause, recommendedResolution, safetyWarnings }
    })
    response.json({ draft, version: snapshot.incident.version })
  })

  router.get('/ai/recommendations', async (request, response) => {
    const before = request.query.before
    if (before !== undefined && typeof before !== 'string') throw new HttpError(400, 'Invalid recommendation cursor.')
    response.json(await asStaff(request, async (tx, scope, incident) => ({
      ...await readRecommendations(tx, scope, incident, before), ...options(scope, incident),
    })))
  })

  router.post('/ai/recommendations', async (request, response) => {
    const snapshot = await asStaff(request, async (tx, scope, incident) => {
      const parsed = generateBody.safeParse(request.body)
      if (!parsed.success) throw new HttpError(400, 'An incident version is required.')
      assertCurrentVersion(incident, parsed.data.version)
      const count = await tx.incidentAiRecommendation.count({
        where: { organizationId: scope.organizationId, incidentId: incident.id, sourceVersion: incident.version },
      })
      const summary = runtime?.requiresSummary
        ? approvedSummary(scope, incident, parsed.data.approval) : null
      return { incident, cached: count === 2, summary, userId: scope.userId }
    })
    if (snapshot.cached) {
      response.json(await asStaff(request, async (tx, scope, incident) => {
        assertCurrentVersion(incident, snapshot.incident.version)
        return { ...await readRecommendations(tx, scope, incident), ...options(scope, incident) }
      }))
      return
    }
    if (!runtime) throw new HttpError(503, 'AI recommendations are disabled.')
    if (!snapshot.summary && availability(snapshot.incident) !== 'available') {
      throw new HttpError(403, 'This incident is not approved for live AI.')
    }
    const workspace = snapshot.incident.organizationId
    await withGeneration(workspace, !!snapshot.summary, async () => {
      const source = leanIncidentInput(snapshot.incident)
      const input = snapshot.summary ?? source
      // Prisma connections and workspace context are released during provider work.
      const category = validateRecommendation('categorization', await runtime.provider.generate('categorization', input))
      const priority = validateRecommendation('priority', await runtime.provider.generate('priority', input))
      const result = await asStaff(request, async (tx, scope, found) => {
        const incident = await lockIncident(tx, scope, found.id)
        assertCurrentVersion(incident, snapshot.incident.version)
        const fingerprint = triageFingerprint(leanIncidentInput(incident))
        const authorized = snapshot.summary
          ? scope.role === 'ADMIN' && scope.userId === snapshot.userId
          : runtime.allowsInput(scope.organizationId, incident.id, fingerprint)
        if (!authorized || fingerprint !== triageFingerprint(source)) {
          throw new HttpError(409, 'The incident changed while recommendations were generated.')
        }
        const common = {
          organizationId: scope.organizationId, incidentId: incident.id, requesterId: scope.userId,
          model: runtime.model, promptVersion: snapshot.summary ? 'summary-v1' : promptVersion, sourceVersion: incident.version, sourceFingerprint: fingerprint,
          sourceCategory: incident.category, sourcePriority: incident.priority,
        }
        await tx.incidentAiRecommendation.createMany({
          data: [{ ...common, kind: 'CATEGORY', suggestion: category }, { ...common, kind: 'PRIORITY', suggestion: priority }],
          skipDuplicates: true,
        })
        return { ...await readRecommendations(tx, scope, incident), ...options(scope, incident) }
      })
      response.status(201).json(result)
    })
  })

  router.post('/ai/recommendations/:recommendationId/review', async (request, response) => {
    response.json(await asStaff(request, (tx, scope, incident) => {
      const input = reviewBody.safeParse(request.body)
      if (!input.success) throw new HttpError(400, 'Invalid review decision, value, or incident version.')
      return reviewRecommendation(tx, scope, incident.id, request.params.recommendationId, input.data)
    }))
  })

  return router
}
