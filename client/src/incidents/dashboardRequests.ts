import { api, ApiError } from '../lib/api.ts'
import type { createRequestScope } from '../lib/requestScope.ts'
import { priorities, transitions } from './model.ts'
import type { Priority, Status } from './model.ts'

export const statuses = Object.keys(transitions) as Status[]
type Summary = {
  activeIncidents: number
  activeP1Incidents: number
  incidentsByStatus: Record<Status, number>
  activeIncidentsByPriority: Record<Priority, number>
}
export type DashboardState =
  | { kind: 'loading' | 'denied' | 'error' }
  | { kind: 'ready'; summary: Summary; refreshedAt: Date }

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

export function refreshDashboard(
  requests: ReturnType<typeof createRequestScope>, path: string,
  update: (state: DashboardState) => void, expire: (error: ApiError) => void,
) {
  return requests.run('dashboard', async request => {
    const summary = await api<Summary>(path + '/analytics/summary', 'GET', undefined, request.signal)
    if (!isCount(summary?.activeIncidents) || !isCount(summary.activeP1Incidents) ||
        !statuses.every(status => isCount(summary.incidentsByStatus?.[status])) ||
        !priorities.every(priority => isCount(summary.activeIncidentsByPriority?.[priority]))) {
      throw new Error('Invalid dashboard summary.')
    }
    request.commit(() => update({ kind: 'ready', summary, refreshedAt: new Date() }))
  }, {
    start: () => update({ kind: 'loading' }),
    error(error) {
      if (error instanceof ApiError && error.status === 401) return expire(new ApiError(401, 'Sign in to continue.'))
      const denied = error instanceof ApiError && (error.status === 403 || error.status === 404)
      update({ kind: denied ? 'denied' : 'error' })
    },
  })
}
