import type { Prisma } from '@prisma/client'
import { Router } from 'express'
import type { Request } from 'express'
import type { Auth } from '../auth.ts'
import { openWorkspace } from '../workspace-access.ts'
import { addComment, createIncident, findIncident, incidentView, listActivity, listAssignees, listIncidents, staffOnly, updateIncident } from './service.ts'
import type { IncidentScope } from './service.ts'
import { summarizeIncidentCounts } from './dashboard-summary.ts'

export function incidentRoutes(auth: Auth) {
  const router = Router({ mergeParams: true })
  function inWorkspace<T>(request: Request, run: (tx: Prisma.TransactionClient, scope: IncidentScope) => Promise<T>) {
    return auth.asUser(request, async (tx, userId) => {
      const membership = await openWorkspace(tx, userId, String(request.params.workspaceId ?? ''))
      return run(tx, membership)
    })
  }
  router.get('/incident-assignees', async (request, response) => {
    response.json({ assignees: await inWorkspace(request, listAssignees) })
  })
  router.get('/analytics/summary', async (request, response) => {
    const summary = await inWorkspace(request, async (tx, scope) => {
      staffOnly(scope)
      const groups = await tx.incident.groupBy({
        by: ['status', 'priority'], where: { organizationId: scope.organizationId }, _count: { _all: true },
      })
      return summarizeIncidentCounts(groups.map(({ status, priority, _count }) => ({ status, priority, count: _count._all })))
    })
    response.json(summary)
  })
  router.get('/incidents', async (request, response) => {
    response.json(await inWorkspace(request, (tx, scope) => listIncidents(tx, scope, request.query)))
  })
  router.post('/incidents', async (request, response) => {
    const incident = await inWorkspace(request, (tx, scope) => createIncident(tx, scope, request.body))
    response.status(201).json({ incident })
  })
  router.get('/incidents/:incidentId', async (request, response) => {
    const incident = await inWorkspace(request, async (tx, scope) =>
      incidentView(await findIncident(tx, scope, request.params.incidentId), scope.role))
    response.json({ incident })
  })
  router.patch('/incidents/:incidentId', async (request, response) => {
    const incident = await inWorkspace(request, (tx, scope) =>
      updateIncident(tx, scope, request.params.incidentId, request.body))
    response.json({ incident })
  })
  router.get('/incidents/:incidentId/comments', async (request, response) => {
    response.json(await inWorkspace(request, (tx, scope) =>
      listActivity(tx, scope, request.params.incidentId, 'comments', request.query.before)))
  })
  router.post('/incidents/:incidentId/comments', async (request, response) => {
    const comment = await inWorkspace(request, (tx, scope) =>
      addComment(tx, scope, request.params.incidentId, request.body))
    response.status(201).json({ comment })
  })
  router.get('/incidents/:incidentId/events', async (request, response) => {
    response.json(await inWorkspace(request, (tx, scope) =>
      listActivity(tx, scope, request.params.incidentId, 'events', request.query.before)))
  })
  return router
}
