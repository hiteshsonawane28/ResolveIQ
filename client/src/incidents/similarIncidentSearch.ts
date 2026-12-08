import { api, ApiError } from '../lib/api.ts'
import type { createRequestScope } from '../lib/requestScope.ts'
import { categories, priorities, transitions } from './model.ts'
import type { IncidentRow } from './model.ts'

type SimilarIncident = Pick<IncidentRow, 'id' | 'number' | 'title' | 'status' | 'category' | 'priority'> & {
  similarity: number
}

export type SimilarSearchState =
  | { kind: 'idle' | 'loading' }
  | { kind: 'results'; matches: SimilarIncident[] }
  | { kind: 'error'; message: string }

function readMatches(result: { matches?: unknown } | null | undefined): SimilarIncident[] {
  if (!Array.isArray(result?.matches)) throw new Error('Invalid similar incident response.')
  return result.matches.slice(0, 5).map(value => {
    if (!value || typeof value !== 'object') throw new Error('Invalid similar incident summary.')
    const { id, number, title, status, category, priority, similarity } = value as Partial<SimilarIncident>
    if (typeof id !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id) ||
        typeof number !== 'string' || !/^INC-\d{4,}$/.test(number) || typeof title !== 'string' ||
        typeof status !== 'string' || !Object.hasOwn(transitions, status) ||
        category === undefined || !categories.includes(category) || priority === undefined || !priorities.includes(priority) ||
        typeof similarity !== 'number' || !Number.isFinite(similarity) || similarity < 0 || similarity > 1) {
      throw new Error('Invalid similar incident summary.')
    }
    return { id, number, title, status, category, priority, similarity }
  })
}

function searchError(status?: number) {
  switch (status) {
    case 403: return 'You no longer have access to search for similar incidents in this workspace.'
    case 404: return 'This incident is no longer available in this workspace.'
    case 409: return 'This incident changed during the search. Try again.'
    case 429: return 'Search is busy. Wait a moment before trying again.'
    default: return 'Could not find similar incidents. Try again.'
  }
}

export function findSimilarIncidents(
  requests: ReturnType<typeof createRequestScope>, path: string,
  update: (state: SimilarSearchState) => void, onSessionExpired: (error: ApiError) => void,
) {
  return requests.run('similar', async request => {
    const result = await api<{ matches?: unknown }>(path + '/ai/similar', 'GET', undefined, request.signal, { protectedRead: true })
    request.commit(() => update({ kind: 'results', matches: readMatches(result) }))
  }, {
    start: () => update({ kind: 'loading' }),
    error(error) {
      const status = error instanceof ApiError ? error.status : undefined
      if (status === 401) {
        update({ kind: 'idle' })
        onSessionExpired(new ApiError(401, 'Sign in to continue.'))
      } else if (error instanceof Error && error.name === 'AbortError') {
        update({ kind: 'idle' })
      } else {
        update({ kind: 'error', message: searchError(status) })
      }
    },
  })
}
