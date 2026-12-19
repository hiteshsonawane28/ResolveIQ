import { IncidentCategory, IncidentPriority } from '@prisma/client'
import type { Incident, Prisma } from '@prisma/client'
import { z } from 'zod'
import { HttpError, uuid } from '../http.ts'
import { findIncident, incidentView, staffOnly, updateIncident } from '../incidents/service.ts'
import type { IncidentScope } from '../incidents/service.ts'
import { validateRecommendation } from './contracts.ts'
import { approvalSchema } from './triage-approval.ts'
import { triageFingerprint } from './triage-runtime.ts'

const version = z.number().int().min(1).max(2147483647)
export const generateBody = z.strictObject({ version, approval: approvalSchema.optional() })
export const reviewBody = z.discriminatedUnion('decision', [
  z.strictObject({ version, decision: z.literal('ACCEPTED') }),
  z.strictObject({ version, decision: z.literal('EDITED_ACCEPTED'), value: z.union([z.enum(IncidentCategory), z.enum(IncidentPriority)]) }),
  z.strictObject({ version, decision: z.literal('REJECTED') }),
])
type Review = z.infer<typeof reviewBody>
type Tx = Prisma.TransactionClient
type Stored = Prisma.IncidentAiRecommendationGetPayload<{ include: { review: true } }>

export function leanIncidentInput(incident: Incident) {
  return { title: incident.title, description: incident.description }
}

function sourceChanged(draft: Stored, incident: Incident, fingerprint: string) {
  return draft.sourceFingerprint !== fingerprint || (draft.kind === 'CATEGORY'
    ? draft.sourceCategory !== incident.category : draft.sourcePriority !== incident.priority)
}

function recommendationView(draft: Stored, incident: Incident, fingerprint: string) {
  const review = draft.review && {
    decision: draft.review.decision,
    acceptedValue: draft.review.acceptedCategory ?? draft.review.acceptedPriority,
    reviewerId: draft.review.reviewerId,
    reviewedAt: draft.review.reviewedAt,
  }
  const details = {
    id: draft.id, sourceVersion: draft.sourceVersion, createdAt: draft.createdAt,
    stale: !review && sourceChanged(draft, incident, fingerprint), review,
  }
  return draft.kind === 'CATEGORY'
    ? { ...details, kind: draft.kind, suggestion: validateRecommendation('categorization', draft.suggestion) }
    : { ...details, kind: draft.kind, suggestion: validateRecommendation('priority', draft.suggestion) }
}

function condition(scope: IncidentScope, incidentId: string) {
  return { organizationId: scope.organizationId, incidentId }
}

export async function readRecommendations(tx: Tx, scope: IncidentScope, incident: Incident, before?: string) {
  const where = condition(scope, incident.id)
  let cursor: Prisma.IncidentAiRecommendationWhereInput = {}
  if (before !== undefined) {
    if (!uuid.test(before)) throw new HttpError(400, 'Invalid recommendation cursor.')
    const anchor = await tx.incidentAiRecommendation.findFirst({ where: { ...where, id: before } })
    if (!anchor) throw new HttpError(400, 'Invalid recommendation cursor.')
    cursor = { OR: [{ createdAt: { lt: anchor.createdAt } }, { createdAt: anchor.createdAt, id: { lt: anchor.id } }] }
  }
  const rows = await tx.incidentAiRecommendation.findMany({
    where: { ...where, ...cursor }, include: { review: true }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 21,
  })
  const fingerprint = triageFingerprint(leanIncidentInput(incident))
  return {
    recommendations: rows.slice(0, 20).map(row => recommendationView(row, incident, fingerprint)),
    nextCursor: rows.length > 20 ? rows[19].id : null,
  }
}

export function assertCurrentVersion(incident: Incident, expected: number) {
  if (incident.version !== expected) throw new HttpError(409, 'This incident changed. Reload it before continuing.')
}

export async function lockIncident(tx: Tx, scope: IncidentScope, incidentId: string) {
  staffOnly(scope)
  // Serialize review decisions with incident edits, including accepts that are no-ops.
  const locked = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM public.incidents WHERE organization_id = ${scope.organizationId}::uuid
      AND id = ${incidentId}::uuid FOR UPDATE
  `
  if (!locked.length) throw new HttpError(404, 'Incident not found.')
  return findIncident(tx, scope, incidentId)
}

export async function reviewRecommendation(tx: Tx, scope: IncidentScope, incidentId: string, id: string, input: Review) {
  if (!uuid.test(id)) throw new HttpError(404, 'Recommendation not found.')
  const current = await lockIncident(tx, scope, incidentId)
  const where = condition(scope, incidentId)
  const draft = await tx.incidentAiRecommendation.findFirst({ where: { ...where, id }, include: { review: true } })
  if (!draft) throw new HttpError(404, 'Recommendation not found.')
  if (draft.review) throw new HttpError(409, 'This recommendation was already reviewed.')
  assertCurrentVersion(current, input.version)
  const fingerprint = triageFingerprint(leanIncidentInput(current))
  const view = recommendationView(draft, current, fingerprint)
  const data: Prisma.IncidentAiReviewUncheckedCreateInput = {
    ...where, recommendationId: id, kind: draft.kind, reviewerId: scope.userId, decision: input.decision,
  }
  let incident = incidentView(current, scope.role)
  if (input.decision !== 'REJECTED') {
    if (view.stale) throw new HttpError(409, 'This recommendation is outdated. Generate a new one.')
    if (view.kind === 'CATEGORY') {
      const parsed = z.enum(IncidentCategory).safeParse(input.decision === 'EDITED_ACCEPTED' ? input.value : view.suggestion.category)
      if (!parsed.success) throw new HttpError(400, 'Choose a valid category.')
      data.acceptedCategory = parsed.data
      if (current.category !== parsed.data) {
        incident = await updateIncident(tx, scope, incidentId, { version: input.version, category: parsed.data })
      }
    } else {
      const parsed = z.enum(IncidentPriority).safeParse(input.decision === 'EDITED_ACCEPTED' ? input.value : view.suggestion.priority)
      if (!parsed.success) throw new HttpError(400, 'Choose a valid priority.')
      data.acceptedPriority = parsed.data
      if (current.priority !== parsed.data) {
        incident = await updateIncident(tx, scope, incidentId, { version: input.version, priority: parsed.data })
      }
    }
  }
  const review = await tx.incidentAiReview.create({ data })
  return { incident, recommendation: recommendationView({ ...draft, review }, current, fingerprint) }
}
