import { api, ApiError } from '../lib/api.ts'
import type { RequestTicket } from '../lib/requestScope.ts'
import type { Comment, Incident, IncidentEvent, IncidentRow } from './model.ts'

export async function createIncident(request: RequestTicket, path: string, body: object, navigate: (id: string) => void) {
  const { incident } = await api<{ incident: IncidentRow }>(path + '/incidents', 'POST', body, request.signal)
  request.commit(() => navigate(incident.id))
}

export async function loadIncidentPage(
  request: RequestTicket, path: string, params: string, apply: (rows: IncidentRow[], cursor: string | null) => void,
) {
  const result = await api<{ incidents: IncidentRow[]; nextCursor: string | null }>(
    path + '/incidents?' + params, 'GET', undefined, request.signal,
  )
  request.commit(() => apply(result.incidents, result.nextCursor))
}

export async function postIncidentComment(request: RequestTicket, path: string, body: object, reset: () => void) {
  await api(path + '/comments', 'POST', body, request.signal)
  request.commit(reset)
}

export async function readActivity(path: string, signal: AbortSignal) {
  const [comments, events] = await Promise.all([
    api<{ comments: Comment[]; nextCursor: string | null }>(path + '/comments', 'GET', undefined, signal),
    api<{ events: IncidentEvent[]; nextCursor: string | null }>(path + '/events', 'GET', undefined, signal),
  ])
  return { comments: comments.comments, events: events.events, commentCursor: comments.nextCursor, eventCursor: events.nextCursor }
}

export async function loadIncident(request: RequestTicket, path: string, apply: (incident: Incident, activity: Awaited<ReturnType<typeof readActivity>>) => void) {
  const [record, activity] = await Promise.all([
    api<{ incident: Incident }>(path, 'GET', undefined, request.signal),
    readActivity(path, request.signal),
  ])
  request.commit(() => apply(record.incident, activity))
}

export async function saveIncident(request: RequestTicket, path: string, patch: object, apply: (incident: Incident) => void, onConflict: () => void) {
  try {
    const { incident } = await api<{ incident: Incident }>(path, 'PATCH', patch, request.signal)
    request.commit(() => apply(incident))
  } catch (error) {
    if (error instanceof ApiError && error.status === 409) request.commit(onConflict)
    throw error
  }
}
