import { createHash } from 'node:crypto'
import { z } from 'zod'
import { HttpError } from '../http.ts'

const symptoms = [
  'Sign-in fails', 'Permission denied', 'Connection lost', 'Network is slow',
  'Application crashes', 'Unexpected application behavior', 'Device will not start',
  'Peripheral malfunction', 'Service unavailable', 'Other technical issue',
] as const
const impacts = [
  'One person can continue with a workaround', 'One person cannot work',
  'A team can continue with a workaround', 'A team cannot work',
  'Multiple teams cannot work', 'Impact unknown',
] as const

export const approvalSchema = z.strictObject({
  scope: z.string().regex(/^[0-9a-f]{64}$/),
  symptom: z.enum(symptoms),
  impact: z.enum(impacts),
  approved: z.literal(true),
})

type Actor = { role: string; userId: string; organizationId: string }
type Source = { id: string; version: number }
type Purpose = 'summary' | 'resolution'

function approvalScope(actor: Actor, incident: Source, purpose: Purpose) {
  if (actor.role !== 'ADMIN') return null
  // Scope prevents a stale form being submitted for another account or incident.
  // The authenticated workspace role, not this public digest, authorizes approval.
  return createHash('sha256').update(JSON.stringify([
    purpose === 'resolution' ? 'resolution-v1' : 'summary-v1', actor.organizationId, actor.userId, incident.id, incident.version,
  ])).digest('hex')
}

export function approvalOptions(actor: Actor, incident: Source) {
  const scope = approvalScope(actor, incident, 'summary')
  if (!scope) return null
  return { scope, resolutionScope: approvalScope(actor, incident, 'resolution'), symptoms, impacts, version: incident.version }
}

export function approvedSummary(actor: Actor, incident: Source, approval?: z.infer<typeof approvalSchema>, purpose: Purpose = 'summary') {
  const scope = approvalScope(actor, incident, purpose)
  if (!scope || !approval || approval.scope !== scope) {
    throw new HttpError(403, 'A workspace admin must approve this incident summary.')
  }
  // Strict enums are the entire outbound incident payload. No free text or IDs.
  return { title: approval.symptom, description: approval.impact }
}

// Limit bursts on this instance. Provider quota remains the account-wide limit.
export function generationBudget() {
  const recent: { workspace: string; at: number }[] = []
  return (workspace: string, now = Date.now()) => {
    while (recent.length && recent[0].at <= now - 60000) recent.shift()
    if (recent.length >= 6 || recent.filter(item => item.workspace === workspace).length >= 2) {
      throw new HttpError(429, 'AI generation limit reached. Try again in a minute.')
    }
    recent.push({ workspace, at: now })
  }
}
