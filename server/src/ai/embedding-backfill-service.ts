import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import type { EmbeddingBackfillJob, Incident, Prisma } from '@prisma/client'
import { HttpError } from '../http.ts'
import { formatIncidentNumber } from '../incidents/service.ts'
import { fingerprintIncidentText, incidentEmbeddingInputFormatVersion } from './embedding-provider.ts'
import { mockEmbeddingProvider } from './mock-embedding-provider.ts'
import { prepareMockIncidentEmbedding, storeMockIncidentEmbedding } from './mock-incident-embedding.ts'

export const backfillLimits = { scanPage: 20, batch: 10, scanPerJob: 250, batchMs: 5000, leaseMs: 30_000, idleMs: 86_400_000, attempts: 3 }

const pendingStates = ['REVIEW', 'APPROVED', 'NEEDS_REVIEW'] as const
const reviewStates = ['REVIEW', 'NEEDS_REVIEW'] as const
const sourceFields = { id: true, organizationId: true, title: true, description: true, number: true, version: true } as const
type Tx = Prisma.TransactionClient
type Job = EmbeddingBackfillJob
type Work = { incidentId: string; fingerprint: string }
type ReviewTokenFor = (job: Job, incident: Pick<Incident, 'id' | 'version'>, fingerprint: string) => string
type ReviewDecision = { action: 'approve'; items: { incidentId: string; reviewToken: string }[] }
  | { action: 'skip'; incidentIds: string[] }
export type BackfillResult = { vector: number[] } | { failure: 'INVALID_RESPONSE' | 'PROVIDER_UNAVAILABLE' } | { changed: true }

const jobKey = (organizationId: string, id: string) => ({ organizationId_id: { organizationId, id } })
const jobItems = (job: Job) => ({ organizationId: job.organizationId, jobId: job.id })
const itemKey = (job: Job, incidentId: string) => ({ organizationId_jobId_incidentId: { ...jobItems(job), incidentId } })
const clearLease = { leaseToken: null, leaseExpiresAt: null }

export function createBackfillReviewTokens(secret: string) {
  const key = createHmac('sha256', secret).update('resolveiq:embedding-backfill:review:v1').digest()
  return (userId: string, sessionId: string): ReviewTokenFor => (job, incident, fingerprint) =>
    createHmac('sha256', key).update(JSON.stringify([
      job.organizationId, job.id, job.embeddingModel, job.inputFormatVersion,
      incident.id, incident.version, fingerprint, userId, sessionId,
    ])).digest('base64url')
}

function matchesReviewToken(supplied: string | undefined, expected: string) {
  if (supplied === undefined) return false
  const candidate = Buffer.from(supplied, 'utf8')
  const token = Buffer.from(expected, 'utf8')
  return candidate.length === token.length && timingSafeEqual(candidate, token)
}

export async function findBackfillJob(tx: Tx, organizationId: string, id: string) {
  const job = await tx.embeddingBackfillJob.findUnique({ where: jobKey(organizationId, id) })
  if (!job) throw new HttpError(404, 'Embedding backfill not found.')
  return job
}

export async function lockBackfillJob(tx: Tx, organizationId: string, id: string) {
  const [row] = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM public.embedding_backfill_jobs
    WHERE organization_id = ${organizationId}::uuid AND id = ${id}::uuid FOR UPDATE
  `
  if (!row) throw new HttpError(404, 'Embedding backfill not found.')
  return findBackfillJob(tx, organizationId, id)
}

function isExpired(job: Job, now: Date) {
  return job.state === 'OPEN' && now.getTime() - job.updatedAt.getTime() >= backfillLimits.idleMs
}

function hasLiveLease(job: Job, now: Date) {
  return job.leaseExpiresAt !== null && job.leaseExpiresAt > now
}

function requireOpen(job: Job, now: Date) {
  if (job.state !== 'OPEN' || isExpired(job, now)) throw new HttpError(409, 'This backfill is no longer open.')
  if (job.embeddingModel !== mockEmbeddingProvider.model || job.inputFormatVersion !== incidentEmbeddingInputFormatVersion) {
    throw new HttpError(409, 'The embedding format changed. Cancel this backfill and start another.')
  }
}

function requireIdle(job: Job, now: Date) {
  requireOpen(job, now)
  if (hasLiveLease(job, now)) throw new HttpError(409, 'A batch is already running. Try again shortly.')
}

export function hasBackfillLease(job: Job, token: string, now: Date) {
  return job.state === 'OPEN' && job.leaseToken === token && hasLiveLease(job, now)
}

const scanFinished = (job: Job) => job.cursor >= job.watermark || job.scanned >= backfillLimits.scanPerJob

function hasSavedCursor(job: Job) {
  return job.state === 'COMPLETED' && job.scanned === backfillLimits.scanPerJob &&
    job.cursor > 0 && job.cursor < job.watermark && job.leaseToken === null && job.leaseExpiresAt === null &&
    job.embeddingModel === mockEmbeddingProvider.model && job.inputFormatVersion === incidentEmbeddingInputFormatVersion
}

export async function findBackfillRecovery(tx: Tx, organizationId: string, now: Date) {
  const open = await tx.embeddingBackfillJob.findFirst({ where: { organizationId, state: 'OPEN' } })
  if (open && !isExpired(open, now)) return open

  // A newer completed sweep supersedes older checkpoints, even if it has reached the watermark.
  const completed = await tx.embeddingBackfillJob.findFirst({
    where: { organizationId, state: 'COMPLETED' }, orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
  })
  if (!completed || !hasSavedCursor(completed)) return null
  const remaining = await tx.incident.findFirst({
    where: { organizationId, number: { gt: completed.cursor, lte: completed.watermark } }, select: { id: true },
  })
  return remaining ? completed : null
}

export async function readBackfillStatus(tx: Tx, job: Job, now: Date) {
  const rows = await tx.embeddingBackfillItem.groupBy({ by: ['state'], where: jobItems(job), _count: { _all: true } })
  const counts = Object.fromEntries(rows.map(row => [row.state, row._count._all]))
  const [retryWaiting, failed] = await Promise.all([
    tx.embeddingBackfillItem.count({ where: { ...jobItems(job), state: 'APPROVED', nextAttemptAt: { gt: now } } }),
    tx.embeddingBackfillItem.groupBy({ by: ['failureCode'], where: { ...jobItems(job), state: 'FAILED' }, _count: { _all: true } }),
  ])
  return {
    id: job.id, state: isExpired(job, now) ? 'EXPIRED' : job.state, scanned: job.scanned,
    scanComplete: scanFinished(job), canContinue: hasSavedCursor(job) &&
      (await findBackfillRecovery(tx, job.organizationId, now))?.id === job.id,
    running: job.state === 'OPEN' && hasLiveLease(job, now), retryWaiting, counts,
    failures: failed.map(row => ({ code: row.failureCode, count: row._count._all })),
    createdAt: job.createdAt, updatedAt: job.updatedAt,
  }
}

export async function startBackfill(tx: Tx, organizationId: string, actorId: string, now: Date, continueFromJobId?: string) {
  // Serialize discovery plus insertion across server processes, including replay after a successor completes.
  await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${'resolveiq:backfill:' + organizationId}, 0))`
  if (continueFromJobId) await findBackfillJob(tx, organizationId, continueFromJobId)
  await tx.embeddingBackfillJob.updateMany({
    where: { organizationId, state: 'OPEN', updatedAt: { lte: new Date(now.getTime() - backfillLimits.idleMs) } },
    data: { state: 'EXPIRED', ...clearLease },
  })
  const recoverable = await findBackfillRecovery(tx, organizationId, now)
  if (recoverable?.state === 'OPEN' && !continueFromJobId) return recoverable
  const previous = recoverable?.state === 'COMPLETED' ? recoverable : undefined
  if (continueFromJobId && previous?.id !== continueFromJobId) {
    throw new HttpError(409, 'This backfill cannot be continued. Refresh the workspace backfill.')
  }
  if (previous && !continueFromJobId) throw new HttpError(409, 'Continue the saved backfill before starting a new sweep.')

  const last = previous ? undefined : await tx.incident.findFirst({
    where: { organizationId }, orderBy: { number: 'desc' }, select: { number: true },
  })
  // Concurrent requests find the same open job through the partial unique index.
  await tx.$executeRaw`
    INSERT INTO public.embedding_backfill_jobs
      (id, organization_id, created_by, embedding_model, input_format_version, watermark, cursor, updated_at)
    VALUES (${randomUUID()}::uuid, ${organizationId}::uuid, ${actorId}::uuid, ${mockEmbeddingProvider.model},
      ${incidentEmbeddingInputFormatVersion}, ${previous?.watermark ?? last?.number ?? 0}, ${previous?.cursor ?? 0}, ${now})
    ON CONFLICT (organization_id) WHERE state = 'OPEN' DO NOTHING
  `
  return tx.embeddingBackfillJob.findFirstOrThrow({ where: { organizationId, state: 'OPEN' } })
}

async function finishIfDone(tx: Tx, job: Job, now: Date) {
  if (!scanFinished(job) || await tx.embeddingBackfillItem.count({ where: { ...jobItems(job), state: { in: [...pendingStates] } } })) {
    return job
  }
  return tx.embeddingBackfillJob.update({
    where: jobKey(job.organizationId, job.id), data: { state: 'COMPLETED', ...clearLease, updatedAt: now },
  })
}

function reviewPage(tx: Tx, job: Job) {
  return tx.embeddingBackfillItem.findMany({
    where: { ...jobItems(job), state: { in: [...reviewStates] } }, orderBy: { incident: { number: 'asc' } },
    take: backfillLimits.batch, include: { incident: { select: sourceFields } },
  })
}

export async function readBackfillReview(tx: Tx, job: Job, now: Date, tokenFor: ReviewTokenFor) {
  requireOpen(job, now)
  return (await reviewPage(tx, job)).map(({ incident, fingerprint, state }) => {
    const changed = state === 'NEEDS_REVIEW' || fingerprintIncidentText(incident) !== fingerprint
    const summary = { incidentId: incident.id, number: formatIncidentNumber(incident.number), changed }
    return changed ? summary : {
      ...summary, title: incident.title, description: incident.description, reviewToken: tokenFor(job, incident, fingerprint),
    }
  })
}

export async function prepareBackfillPage(tx: Tx, job: Job, now: Date) {
  requireIdle(job, now)
  const review = await reviewPage(tx, job)
  const data = { ...clearLease, updatedAt: now }
  if (review.length) {
    for (const item of review) {
      const fingerprint = fingerprintIncidentText(item.incident)
      if (item.state === 'NEEDS_REVIEW' || fingerprint !== item.fingerprint) {
        await tx.embeddingBackfillItem.update({ where: itemKey(job, item.incidentId),
          data: { fingerprint, state: 'REVIEW', attempts: 0, nextAttemptAt: null, failureCode: null } })
      }
    }
  } else if (!scanFinished(job)) {
    const take = Math.min(backfillLimits.scanPage, backfillLimits.scanPerJob - job.scanned)
    const incidents = await tx.incident.findMany({
      where: { organizationId: job.organizationId, number: { gt: job.cursor, lte: job.watermark } },
      orderBy: { number: 'asc' }, take, select: sourceFields,
    })
    const cached = new Map((await tx.incidentEmbedding.findMany({
      where: { organizationId: job.organizationId, incidentId: { in: incidents.map(incident => incident.id) },
        embeddingModel: job.embeddingModel, inputFormatVersion: job.inputFormatVersion },
      select: { incidentId: true, sourceTextFingerprint: true },
    })).map(row => [row.incidentId, row.sourceTextFingerprint]))
    const items: Prisma.EmbeddingBackfillItemCreateManyInput[] = []
    let scanned = 0
    let cursor = job.cursor
    for (const incident of incidents) {
      const fingerprint = fingerprintIncidentText(incident)
      if (cached.get(incident.id) !== fingerprint) items.push({ ...jobItems(job), incidentId: incident.id, fingerprint })
      scanned++
      cursor = incident.number
      if (items.length === backfillLimits.batch) break
    }
    if (items.length) await tx.embeddingBackfillItem.createMany({ data: items })
    if (scanned === incidents.length && incidents.length < take) cursor = job.watermark
    Object.assign(data, { cursor, scanned: job.scanned + scanned })
  }
  const updated = await tx.embeddingBackfillJob.update({ where: jobKey(job.organizationId, job.id), data })
  return finishIfDone(tx, updated, now)
}

export async function decideBackfillItems(tx: Tx, job: Job, now: Date, action: ReviewDecision, tokenFor: ReviewTokenFor) {
  requireIdle(job, now)
  const approvals = action.action === 'approve' ? new Map(action.items.map(item => [item.incidentId, item.reviewToken])) : null
  const incidentIds = action.action === 'approve' ? action.items.map(item => item.incidentId) : action.incidentIds
  const items = await tx.embeddingBackfillItem.findMany({
    where: { ...jobItems(job), incidentId: { in: incidentIds } }, include: { incident: { select: sourceFields } },
  })
  if (items.length !== incidentIds.length) throw new HttpError(404, 'A backfill item was not found.')
  const decision = approvals ? 'APPROVED' : 'SKIPPED'
  for (const item of items) {
    if (approvals && (fingerprintIncidentText(item.incident) !== item.fingerprint ||
      !matchesReviewToken(approvals.get(item.incidentId), tokenFor(job, item.incident, item.fingerprint)))) {
      throw new HttpError(409, 'This review is stale. Load the current incident text and review it again.')
    }
    if (item.state === decision) continue
    if (approvals && item.state !== 'REVIEW') {
      throw new HttpError(409, 'The incident text must be prepared and reviewed again.')
    }
    if (!approvals && item.state !== 'REVIEW' && item.state !== 'NEEDS_REVIEW') {
      throw new HttpError(409, 'This item is already approved or finished.')
    }
    await tx.embeddingBackfillItem.update({ where: itemKey(job, item.incidentId), data: { state: decision } })
  }
  const updated = await tx.embeddingBackfillJob.update({
    where: jobKey(job.organizationId, job.id), data: { ...clearLease, updatedAt: now },
  })
  return finishIfDone(tx, updated, now)
}

export async function claimBackfillBatch(tx: Tx, job: Job, now: Date, retryOnly: boolean) {
  requireIdle(job, now)
  const items = await tx.embeddingBackfillItem.findMany({
    where: { ...jobItems(job), state: 'APPROVED', ...(retryOnly && { attempts: { gt: 0 } }),
      OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }] },
    orderBy: { incident: { number: 'asc' } }, select: { incidentId: true, fingerprint: true }, take: backfillLimits.batch,
  })
  if (!items.length) {
    await finishIfDone(tx, job, now)
    return null
  }
  const token = randomUUID()
  await tx.embeddingBackfillJob.update({ where: jobKey(job.organizationId, job.id), data: {
    leaseToken: token, leaseExpiresAt: new Date(now.getTime() + backfillLimits.leaseMs), updatedAt: now,
  } })
  return { token, items }
}

export async function finishBackfillItem(tx: Tx, job: Job, work: Work, incident: Incident, result: BackfillResult, now: Date) {
  const where = itemKey(job, incident.id)
  const item = await tx.embeddingBackfillItem.findUnique({ where })
  if (!item || item.state !== 'APPROVED' || item.fingerprint !== work.fingerprint) return
  if ('changed' in result || fingerprintIncidentText(incident) !== item.fingerprint) {
    await tx.embeddingBackfillItem.update({ where, data: { state: 'NEEDS_REVIEW', nextAttemptAt: null, failureCode: null } })
    return
  }
  if ('failure' in result) {
    const attempts = item.attempts + 1
    const retry = result.failure === 'PROVIDER_UNAVAILABLE' && attempts < backfillLimits.attempts
    const delayMs = (attempts === 1 ? 5000 : 30_000) + Math.floor(Math.random() * 1000)
    await tx.embeddingBackfillItem.update({ where, data: { attempts, state: retry ? 'APPROVED' : 'FAILED',
      failureCode: result.failure, nextAttemptAt: retry ? new Date(now.getTime() + delayMs) : null } })
    return
  }
  const snapshot = prepareMockIncidentEmbedding(incident, item.fingerprint)
  const saved = await storeMockIncidentEmbedding(tx, incident, snapshot, result.vector)
  await tx.embeddingBackfillItem.update({ where, data: {
    state: saved.refreshed ? 'REFRESHED' : 'CURRENT', nextAttemptAt: null, failureCode: null,
  } })
}

export async function releaseBackfillBatch(tx: Tx, job: Job, token: string, now: Date) {
  if (job.leaseToken !== token || job.state !== 'OPEN') return job
  const released = await tx.embeddingBackfillJob.update({
    where: jobKey(job.organizationId, job.id), data: { ...clearLease, updatedAt: now },
  })
  return finishIfDone(tx, released, now)
}

export async function cancelBackfill(tx: Tx, job: Job, now: Date) {
  if (job.state !== 'OPEN') return job
  return tx.embeddingBackfillJob.update({ where: jobKey(job.organizationId, job.id), data: {
    state: isExpired(job, now) ? 'EXPIRED' : 'CANCELLED', ...clearLease, updatedAt: now,
  } })
}
