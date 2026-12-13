import type { Incident, IncidentStatus } from '@prisma/client'
import { uuid } from '../http.ts'

type QueuePreset = 'unassigned-active' | 'my-active'
const activeStatuses: readonly IncidentStatus[] = ['OPEN', 'ACKNOWLEDGED', 'IN_PROGRESS']

export function isActiveIncidentStatus(status: IncidentStatus): boolean {
  return activeStatuses.includes(status)
}

export function staffQueueFilter(preset: QueuePreset, authenticatedUserId: string) {
  if (typeof authenticatedUserId !== 'string' || !uuid.test(authenticatedUserId)) {
    throw new TypeError('Expected an authenticated staff UUID.')
  }
  if (preset !== 'unassigned-active' && preset !== 'my-active') throw new TypeError('Unknown staff queue.')

  return { status: { in: [...activeStatuses] }, assigneeId: preset === 'unassigned-active' ? null : authenticatedUserId }
}

/** The caller supplies workspace-scoped incidents and the staff ID from its authenticated context. */
export function filterStaffQueue<T extends Pick<Incident, 'status' | 'assigneeId'>>(
  incidents: readonly T[], preset: QueuePreset, authenticatedUserId: string,
): T[] {
  const filter = staffQueueFilter(preset, authenticatedUserId)
  return incidents.filter(incident => filter.status.in.includes(incident.status) && incident.assigneeId === filter.assigneeId)
}
