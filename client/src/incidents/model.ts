export const labels = {
  OPEN: 'Open', ACKNOWLEDGED: 'Acknowledged', IN_PROGRESS: 'In progress', RESOLVED: 'Resolved', CLOSED: 'Closed',
  ACCESS: 'Access', HARDWARE: 'Hardware', SOFTWARE: 'Software', NETWORK: 'Network', OTHER: 'Other',
} as const

export const transitions = {
  OPEN: ['ACKNOWLEDGED'], ACKNOWLEDGED: ['IN_PROGRESS'], IN_PROGRESS: ['RESOLVED'],
  RESOLVED: ['CLOSED', 'IN_PROGRESS'], CLOSED: ['IN_PROGRESS'],
} as const
export type Status = keyof typeof transitions
export const priorities = ['P1', 'P2', 'P3', 'P4'] as const
export const categories = ['ACCESS', 'HARDWARE', 'SOFTWARE', 'NETWORK', 'OTHER'] as const
export type Priority = typeof priorities[number]
export type Category = typeof categories[number]
export type IncidentRow = {
  id: string; number: string; title: string; status: Status; priority: Priority; category: Category
  assigneeId?: string | null; version: number; updatedAt: string
}
export type Incident = IncidentRow & { description: string; resolution: string | null }
export type Assignee = { id: string; displayName: string }
export type Comment = { id: string; body: string; visibility: 'PUBLIC' | 'INTERNAL'; createdAt: string }
export type IncidentEvent = {
  id: string; type: string; createdAt: string; visibility: 'PUBLIC' | 'INTERNAL'
  details: { to?: string | null; from?: string | null; reason?: string; resolution?: string | null; priority?: { from: Priority; to: Priority }; category?: { from: Category; to: Category } }
}
export type Timeline = { comments: Comment[]; events: IncidentEvent[]; commentCursor: string | null; eventCursor: string | null }

export function incidentLocation(hash = window.location.hash) {
  const [, workspaceId, incidentId] = /^#workspace\/([0-9a-f-]+)\/incidents(?:\/([0-9a-f-]+))?$/i.exec(hash) ?? []
  return { workspaceId, incidentId }
}
