import type { IncidentPriority, IncidentStatus } from '@prisma/client'
import { isActiveIncidentStatus } from './queue-semantics.ts'

export type IncidentCountGroup = Readonly<{
  status: IncidentStatus
  priority: IncidentPriority
  count: number
}>

export type IncidentDashboardSummary = {
  activeIncidents: number
  activeP1Incidents: number
  incidentsByStatus: Record<IncidentStatus, number>
  activeIncidentsByPriority: Record<IncidentPriority, number>
}

function addCount(total: number, count: number): number {
  const sum = total + count
  if (!Number.isSafeInteger(sum)) throw new RangeError('Dashboard total exceeds the safe integer range.')
  return sum
}

/** Accept at most one group per status/priority pair. Missing pairs contribute zero. */
export function summarizeIncidentCounts(groups: readonly IncidentCountGroup[]): IncidentDashboardSummary {
  if (!Array.isArray(groups)) throw new TypeError('Expected an array of incident count groups.')

  const incidentsByStatus: Record<IncidentStatus, number> = {
    OPEN: 0, ACKNOWLEDGED: 0, IN_PROGRESS: 0, RESOLVED: 0, CLOSED: 0,
  }
  const activeIncidentsByPriority: Record<IncidentPriority, number> = { P1: 0, P2: 0, P3: 0, P4: 0 }
  const seen = new Set<string>()
  let activeIncidents = 0

  for (const group of groups) {
    if (!group || typeof group !== 'object') throw new TypeError('Invalid incident count group.')
    const { status, priority, count }: IncidentCountGroup = group
    if (typeof status !== 'string' || !Object.hasOwn(incidentsByStatus, status)) throw new TypeError('Invalid incident status.')
    if (typeof priority !== 'string' || !Object.hasOwn(activeIncidentsByPriority, priority)) throw new TypeError('Invalid incident priority.')
    if (!Number.isSafeInteger(count) || count < 0) throw new RangeError('Count must be a nonnegative safe integer.')

    const pair = status + ':' + priority
    if (seen.has(pair)) throw new TypeError('Duplicate incident status/priority group.')
    seen.add(pair)

    incidentsByStatus[status] = addCount(incidentsByStatus[status], count)
    if (isActiveIncidentStatus(status)) {
      activeIncidentsByPriority[priority] = addCount(activeIncidentsByPriority[priority], count)
      activeIncidents = addCount(activeIncidents, count)
    }
  }

  return { activeIncidents, activeP1Incidents: activeIncidentsByPriority.P1, incidentsByStatus, activeIncidentsByPriority }
}
