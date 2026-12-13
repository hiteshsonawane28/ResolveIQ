import { IncidentCategory, IncidentPriority, IncidentStatus } from '@prisma/client'
import type { Incident, IncidentEventType, IncidentVisibility, Prisma, WorkspaceRole } from '@prisma/client'
import { HttpError, textField, uuid } from '../http.ts'
import { staffQueueFilter } from './queue-semantics.ts'

export type IncidentScope = { organizationId: string; userId: string; role: WorkspaceRole }
type Tx = Prisma.TransactionClient

const transitions: Record<IncidentStatus, readonly IncidentStatus[]> = {
  OPEN: ['ACKNOWLEDGED'],
  ACKNOWLEDGED: ['IN_PROGRESS'],
  IN_PROGRESS: ['RESOLVED'],
  RESOLVED: ['CLOSED', 'IN_PROGRESS'],
  CLOSED: ['IN_PROGRESS'],
}

export function staffOnly(scope: IncidentScope) {
  if (scope.role === 'REPORTER') throw new HttpError(403, 'Agent or admin access is required.')
}

export function incidentView(incident: Incident, role: WorkspaceRole) {
  const { organizationId: _organizationId, number, assigneeId, ...record } = incident
  return {
    ...record, number: formatIncidentNumber(number),
    ...(role !== 'REPORTER' && { assigneeId }),
  }
}

export function formatIncidentNumber(number: number) {
  return 'INC-' + String(number).padStart(4, '0')
}

export function enumValue<T extends string>(input: unknown, values: Record<string, T>, label: string): T {
  if (typeof input !== 'string' || !Object.values(values).includes(input as T)) {
    throw new HttpError(400, `Invalid ${label}.`)
  }
  return input as T
}

export function objectBody(input: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(key => !allowed.includes(key))) {
    throw new HttpError(400, 'Invalid fields in request.')
  }
  return input as Record<string, unknown>
}

function visibleIncidents(scope: IncidentScope): Prisma.IncidentWhereInput {
  return { organizationId: scope.organizationId, ...(scope.role === 'REPORTER' && { reporterId: scope.userId }) }
}

export async function findIncident(tx: Tx, scope: IncidentScope, id: string) {
  if (!uuid.test(id)) throw new HttpError(404, 'Incident not found.')
  const record = await tx.incident.findFirst({ where: { ...visibleIncidents(scope), id } })
  if (!record) throw new HttpError(404, 'Incident not found.')
  return record
}

async function appendEvent(
  tx: Tx, scope: IncidentScope, incidentId: string, type: IncidentEventType,
  visibility: IncidentVisibility, details: Prisma.InputJsonObject = {},
) {
  await tx.incidentEvent.create({ data: {
    organizationId: scope.organizationId, incidentId, actorId: scope.userId, type, visibility, details,
  } })
}

export async function createIncident(tx: Tx, scope: IncidentScope, input: unknown) {
  const body = objectBody(input, ['title', 'description'])
  const title = textField(body.title, 'Title', 1, 160)
  const description = textField(body.description, 'Description', 1, 4000)
  const [counter] = await tx.$queryRaw<{ number: number }[]>`
    INSERT INTO public.incident_counters (organization_id, next_number)
    VALUES (${scope.organizationId}::uuid, 2)
    ON CONFLICT (organization_id) DO UPDATE SET next_number = incident_counters.next_number + 1
    RETURNING next_number - 1 AS number
  `
  const incident = await tx.incident.create({ data: {
    organizationId: scope.organizationId, reporterId: scope.userId, number: counter.number, title, description,
  } })
  await appendEvent(tx, scope, incident.id, 'CREATED', 'PUBLIC')
  return incidentView(incident, scope.role)
}

export function page<T>(rows: T[], cursor: (row: T) => string) {
  const items = rows.slice(0, 25)
  return { items, nextCursor: rows.length > 25 ? cursor(items[24]) : null }
}

export async function listIncidents(tx: Tx, scope: IncidentScope, query: Record<string, unknown>) {
  const where = visibleIncidents(scope)
  if (query.queue !== undefined) {
    staffOnly(scope)
    if (query.queue !== 'unassigned-active' && query.queue !== 'my-active') throw new HttpError(400, 'Invalid staff queue.')
    if (query.status !== undefined || query.assigneeId !== undefined) {
      throw new HttpError(400, 'Staff queues cannot be combined with status or assignee filters.')
    }
    Object.assign(where, staffQueueFilter(query.queue, scope.userId))
  }
  if (query.status !== undefined) where.status = enumValue(query.status, IncidentStatus, 'status')
  if (query.priority !== undefined) where.priority = enumValue(query.priority, IncidentPriority, 'priority')
  if (query.category !== undefined) where.category = enumValue(query.category, IncidentCategory, 'category')
  if (query.assigneeId !== undefined) {
    staffOnly(scope)
    if (typeof query.assigneeId !== 'string' || !uuid.test(query.assigneeId)) throw new HttpError(400, 'Invalid assignee.')
    where.assigneeId = query.assigneeId
  }
  if (query.before !== undefined) {
    const before = typeof query.before === 'string' && /^\d+$/.test(query.before) ? Number(query.before) : 0
    if (!Number.isInteger(before) || before < 1 || before > 2147483647) throw new HttpError(400, 'Invalid incident cursor.')
    where.number = { lt: before }
  }
  const rows = await tx.incident.findMany({ where, orderBy: { number: 'desc' }, take: 26 })
  const result = page(rows, row => String(row.number))
  return {
    incidents: result.items.map(row => {
      const { description: _description, resolution: _resolution, ...summary } = incidentView(row, scope.role)
      return summary
    }),
    nextCursor: result.nextCursor,
  }
}

export function listAssignees(tx: Tx, scope: IncidentScope) {
  staffOnly(scope)
  return tx.$queryRaw<{ id: string; displayName: string }[]>`
    SELECT id, display_name AS "displayName" FROM public.incident_assignees()
  `
}

export async function updateIncident(tx: Tx, scope: IncidentScope, id: string, input: unknown) {
  const current = await findIncident(tx, scope, id)
  staffOnly(scope)
  const body = objectBody(input, ['version', 'title', 'description', 'priority', 'category', 'assigneeId', 'status', 'resolution', 'reason'])
  if (typeof body.version !== 'number' || !Number.isInteger(body.version) || body.version < 1) {
    throw new HttpError(400, 'An incident version is required.')
  }
  if (body.version !== current.version) throw new HttpError(409, 'This incident changed. Reload it before saving.')
  const next = { ...current }
  if (body.title !== undefined) next.title = textField(body.title, 'Title', 1, 160)
  if (body.description !== undefined) next.description = textField(body.description, 'Description', 1, 4000)
  if (body.priority !== undefined) next.priority = enumValue(body.priority, IncidentPriority, 'priority')
  if (body.category !== undefined) next.category = enumValue(body.category, IncidentCategory, 'category')

  if (body.assigneeId !== undefined && body.assigneeId !== current.assigneeId) {
    if (body.assigneeId === null) {
      next.assigneeId = null
    } else {
      if (typeof body.assigneeId !== 'string' || !uuid.test(body.assigneeId)) throw new HttpError(400, 'Invalid assignee.')
      const [eligible] = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM public.incident_assignees() WHERE id = ${body.assigneeId}::uuid
      `
      if (!eligible) throw new HttpError(400, 'Choose an active agent or admin in this workspace.')
      next.assigneeId = eligible.id
    }
  }

  if (body.status !== undefined) next.status = enumValue(body.status, IncidentStatus, 'status')
  const statusChanged = next.status !== current.status
  const reopening = statusChanged && next.status === 'IN_PROGRESS' && ['RESOLVED', 'CLOSED'].includes(current.status)
  if (statusChanged && !transitions[current.status].includes(next.status)) {
    throw new HttpError(409, 'This status transition is unavailable.')
  }
  if (body.reason !== undefined && !reopening) throw new HttpError(400, 'A reason is only accepted when reopening.')
  if (body.resolution !== undefined && !(statusChanged && next.status === 'RESOLVED')) {
    throw new HttpError(400, 'A resolution summary is only accepted when resolving.')
  }
  const reason = reopening ? textField(body.reason, 'Reopening reason', 1, 1000) : undefined
  if (reopening) next.resolution = null
  if (statusChanged && next.status === 'RESOLVED') next.resolution = textField(body.resolution, 'Resolution', 1, 2000)

  const detailsChanged = next.title !== current.title || next.description !== current.description || next.resolution !== current.resolution
  const classificationChanged = next.priority !== current.priority || next.category !== current.category
  const assignmentChanged = next.assigneeId !== current.assigneeId
  if (!detailsChanged && !classificationChanged && !assignmentChanged && !statusChanged) {
    throw new HttpError(400, 'Make a change before saving.')
  }

  const changed = await tx.incident.updateMany({
    where: { organizationId: scope.organizationId, id, version: current.version },
    data: {
      title: next.title, description: next.description, assigneeId: next.assigneeId, priority: next.priority,
      category: next.category, status: next.status, resolution: next.resolution, version: { increment: 1 },
    },
  })
  if (changed.count !== 1) throw new HttpError(409, 'This incident changed. Reload it before saving.')
  if (statusChanged) await appendEvent(tx, scope, id, 'STATUS_CHANGED', 'PUBLIC', { from: current.status, to: next.status })
  if (detailsChanged || reopening) await appendEvent(tx, scope, id, 'DETAILS_CHANGED', 'INTERNAL', {
    ...(next.title !== current.title && { title: next.title }),
    ...(next.description !== current.description && { description: next.description }),
    ...(next.resolution !== current.resolution && { resolution: next.resolution }),
    ...(reason && { reason }),
  })
  if (classificationChanged) await appendEvent(tx, scope, id, 'CLASSIFICATION_CHANGED', 'INTERNAL', {
    priority: { from: current.priority, to: next.priority }, category: { from: current.category, to: next.category },
  })
  if (assignmentChanged) await appendEvent(tx, scope, id, 'ASSIGNMENT_CHANGED', 'INTERNAL', {
    from: current.assigneeId, to: next.assigneeId,
  })
  return incidentView(await findIncident(tx, scope, id), scope.role)
}

export async function addComment(tx: Tx, scope: IncidentScope, id: string, input: unknown) {
  await findIncident(tx, scope, id)
  const body = objectBody(input, ['body', 'visibility'])
  const visibility = enumValue(body.visibility === undefined ? 'PUBLIC' : body.visibility, {
    PUBLIC: 'PUBLIC', INTERNAL: 'INTERNAL',
  } as const, 'comment visibility')
  if (visibility === 'INTERNAL') staffOnly(scope)
  const comment = await tx.incidentComment.create({ data: {
    organizationId: scope.organizationId, incidentId: id, authorId: scope.userId,
    body: textField(body.body, 'Comment', 1, 4000), visibility,
  } })
  await appendEvent(tx, scope, id, visibility === 'PUBLIC' ? 'COMMENT_ADDED' : 'INTERNAL_NOTE_ADDED', visibility)
  return comment
}

export async function listActivity(tx: Tx, scope: IncidentScope, id: string, kind: 'comments' | 'events', before: unknown) {
  await findIncident(tx, scope, id)
  const where = {
    organizationId: scope.organizationId, incidentId: id,
    ...(scope.role === 'REPORTER' && { visibility: 'PUBLIC' as const }),
  }
  let cursor = {}
  if (before !== undefined) {
    if (typeof before !== 'string' || !uuid.test(before)) throw new HttpError(400, 'Invalid activity cursor.')
    const anchor = kind === 'comments'
      ? await tx.incidentComment.findFirst({ where: { ...where, id: before }, select: { id: true, createdAt: true } })
      : await tx.incidentEvent.findFirst({ where: { ...where, id: before }, select: { id: true, createdAt: true } })
    if (!anchor) throw new HttpError(400, 'Invalid activity cursor.')
    cursor = { OR: [{ createdAt: { lt: anchor.createdAt } }, { createdAt: anchor.createdAt, id: { lt: anchor.id } }] }
  }
  const args = { where: { ...where, ...cursor }, orderBy: [{ createdAt: 'desc' as const }, { id: 'desc' as const }], take: 26 }
  if (kind === 'comments') {
    const { items, nextCursor } = page(await tx.incidentComment.findMany(args), row => row.id)
    return { comments: items, nextCursor }
  }
  const { items, nextCursor } = page(await tx.incidentEvent.findMany(args), row => row.id)
  return {
    events: items.map(event => {
      if (scope.role !== 'REPORTER') return event
      const details = event.details
      if (event.type !== 'STATUS_CHANGED' || !details || typeof details !== 'object' || Array.isArray(details)) {
        return { ...event, details: {} }
      }
      // Public timelines expose only validated status values.
      const statuses = Object.values(IncidentStatus) as unknown[]
      return {
        ...event,
        details: {
          from: statuses.includes(details.from) ? details.from : null,
          to: statuses.includes(details.to) ? details.to : null,
        },
      }
    }),
    nextCursor,
  }
}
