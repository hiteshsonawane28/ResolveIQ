import { Prisma } from '@prisma/client'
import type { Request, Response } from 'express'
import { Router } from 'express'
import { rateLimit } from 'express-rate-limit'
import { z } from 'zod'
import type { Auth } from '../auth.ts'
import { HttpError, uuid } from '../http.ts'
import { lockIncident } from './triage-service.ts'
import { openWorkspace } from '../workspace-access.ts'
import { fingerprintIncidentText } from './embedding-provider.ts'
import type { IncidentEmbeddingProvider } from './embedding-provider.ts'
import { AiProviderError } from './errors.ts'
import { readCurrentEmbedding } from './incident-embedding.ts'
import { generateMockIncidentEmbedding, prepareMockIncidentEmbedding } from './mock-incident-embedding.ts'
import {
  backfillLimits, cancelBackfill, claimBackfillBatch, createBackfillReviewTokens, decideBackfillItems, findBackfillJob, finishBackfillItem,
  findBackfillRecovery,
  hasBackfillLease, lockBackfillJob, prepareBackfillPage, readBackfillReview, readBackfillStatus, releaseBackfillBatch, startBackfill,
} from './embedding-backfill-service.ts'
import type { BackfillResult } from './embedding-backfill-service.ts'

const id = z.string().regex(uuid).transform(value => value.toLowerCase())
const startBody = z.strictObject({ continueFromJobId: id.optional() })
const incidentIds = z.array(id).min(1).max(backfillLimits.batch).refine(ids => new Set(ids).size === ids.length)
const approvals = z.array(z.strictObject({ incidentId: id, reviewToken: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }))
  .min(1).max(backfillLimits.batch).refine(items => new Set(items.map(item => item.incidentId)).size === items.length)
const actionBody = z.union([
  z.strictObject({ action: z.enum(['prepare', 'advance', 'retry', 'cancel']) }),
  z.strictObject({ action: z.literal('approve'), items: approvals }),
  z.strictObject({ action: z.literal('skip'), incidentIds }),
])

export type EmbeddingBackfillOptions = {
  embed?: IncidentEmbeddingProvider['embed']
  now?: () => Date
  mutationLimit?: number
}

export function embeddingBackfillRoutes(auth: Auth, secret: string, options: EmbeddingBackfillOptions = {}) {
  const router = Router({ mergeParams: true })
  const now = options.now ?? (() => new Date())
  const reviewTokensFor = createBackfillReviewTokens(secret)
  let processing = false

  function asAdmin<T>(request: Request, work: (
    tx: Prisma.TransactionClient, organizationId: string, userId: string, sessionId: string,
  ) => Promise<T>) {
    return auth.asUser(request, async (tx, userId, sessionId) => {
      const { workspaceId } = request.params as { workspaceId?: string }
      const scope = await openWorkspace(tx, userId, workspaceId ?? '', true)
      return work(tx, scope.organizationId, userId, sessionId)
    })
  }

  async function recheckAdmin(tx: Prisma.TransactionClient, organizationId: string, userId: string, sessionId: string) {
    await auth.lockActiveSession(tx, userId, sessionId)
    return openWorkspace(tx, userId, organizationId, true)
  }

  async function boundMutation(tx: Prisma.TransactionClient) {
    await tx.$queryRaw`SELECT set_config('lock_timeout', '1000ms', true), set_config('statement_timeout', '2000ms', true)`
  }

  function jobId(request: Request) {
    const parsed = id.safeParse((request.params as { jobId?: string }).jobId)
    if (!parsed.success) throw new HttpError(404, 'Embedding backfill not found.')
    return parsed.data
  }

  const rateOptions = {
    windowMs: 60_000, limit: options.mutationLimit ?? 6, standardHeaders: false as const, legacyHeaders: false,
    message: { error: 'Too many embedding backfill requests. Try again later.' },
  }
  const byAccount = rateLimit({ ...rateOptions, async keyGenerator(request, response) {
    return asAdmin(request, async (_tx, organizationId, userId) => {
      response.locals.backfillWorkspace = organizationId
      return userId
    })
  } })
  const byWorkspace = rateLimit({ ...rateOptions, keyGenerator(_request, response) {
    return response.locals.backfillWorkspace as string
  } })

  const viewStatus = (request: Request, id: string) => asAdmin(request, async (tx, organizationId) =>
    readBackfillStatus(tx, await findBackfillJob(tx, organizationId, id), now()))

  router.post('/embedding-backfills', byAccount, byWorkspace, async (request, response) => {
    const parsed = startBody.safeParse(request.body ?? {})
    if (!parsed.success) throw new HttpError(400, 'Invalid embedding backfill request.')
    const job = await asAdmin(request, async (tx, organizationId, userId, sessionId) => {
      await boundMutation(tx)
      const started = await startBackfill(tx, organizationId, userId, now(), parsed.data.continueFromJobId)
      await recheckAdmin(tx, organizationId, userId, sessionId)
      return readBackfillStatus(tx, started, now())
    })
    response.json({ job })
  })

  router.get('/embedding-backfills/recovery', async (request, response) => {
    const job = await asAdmin(request, async (tx, organizationId) => {
      const checkedAt = now()
      const recovered = await findBackfillRecovery(tx, organizationId, checkedAt)
      if (!recovered) return null
      const status = await readBackfillStatus(tx, recovered, checkedAt)
      return status.state === 'OPEN' || status.canContinue ? status : null
    })
    response.json({ job })
  })

  router.get('/embedding-backfills/:jobId', async (request, response) => {
    response.json({ job: await viewStatus(request, jobId(request)) })
  })

  router.get('/embedding-backfills/:jobId/review', async (request, response) => {
    const items = await asAdmin(request, async (tx, organizationId, userId, sessionId) =>
      readBackfillReview(tx, await findBackfillJob(tx, organizationId, jobId(request)), now(), reviewTokensFor(userId, sessionId)))
    response.json({ items })
  })

  async function advance(request: Request, response: Response, id: string, retryOnly: boolean) {
    if (processing) throw new HttpError(429, 'Embedding backfill is busy. Try again shortly.')
    processing = true
    try {
      const claim = await asAdmin(request, async (tx, organizationId, userId, sessionId) => {
        await boundMutation(tx)
        const job = await lockBackfillJob(tx, organizationId, id)
        await recheckAdmin(tx, organizationId, userId, sessionId)
        return claimBackfillBatch(tx, job, now(), retryOnly)
      })
      if (!claim) return

      try {
        const deadline = performance.now() + backfillLimits.batchMs
        for (const work of claim.items) {
          if (response.destroyed || performance.now() >= deadline) break
          const source = await asAdmin(request, async (tx, organizationId) => {
            const job = await findBackfillJob(tx, organizationId, id)
            if (!hasBackfillLease(job, claim.token, now())) return null
            const item = await tx.embeddingBackfillItem.findUnique({
              where: { organizationId_jobId_incidentId: { organizationId, jobId: id, incidentId: work.incidentId } },
              select: { fingerprint: true, state: true,
                incident: { select: { id: true, organizationId: true, title: true, description: true } } },
            })
            if (!item || item.state !== 'APPROVED' || item.fingerprint !== work.fingerprint) return undefined
            if (fingerprintIncidentText(item.incident) !== work.fingerprint) return { changed: true } as const
            const snapshot = prepareMockIncidentEmbedding(item.incident, work.fingerprint)
            const cached = await readCurrentEmbedding(tx, snapshot.key, snapshot.fingerprint)
            return { snapshot, cached }
          })
          if (source === null) break
          if (!source) continue
          let result: BackfillResult
          try {
            result = 'changed' in source ? { changed: true } : {
              vector: source.cached?.embedding ?? await generateMockIncidentEmbedding(source.snapshot, options.embed),
            }
          } catch (error) {
            if (!(error instanceof AiProviderError)) throw error
            result = { failure: error.code === 'INVALID_RESPONSE' ? 'INVALID_RESPONSE' : 'PROVIDER_UNAVAILABLE' }
          }
          if (response.destroyed) break
          const stillRunning = await asAdmin(request, async (tx, organizationId, userId, sessionId) => {
            await boundMutation(tx)
            const job = await lockBackfillJob(tx, organizationId, id)
            if (!hasBackfillLease(job, claim.token, now())) return false
            const scope = await openWorkspace(tx, userId, organizationId, true)
            const incident = await lockIncident(tx, scope, work.incidentId).catch(error => {
              if (error instanceof HttpError && error.status === 404) return null
              throw error
            })
            await recheckAdmin(tx, organizationId, userId, sessionId)
            const checkedAt = now()
            if (!hasBackfillLease(job, claim.token, checkedAt)) return false
            if (incident) await finishBackfillItem(tx, job, work, incident, result, checkedAt)
            return true
          })
          if (!stillRunning) break
        }
      } finally {
        await asAdmin(request, async (tx, organizationId, userId, sessionId) => {
          await boundMutation(tx)
          const job = await lockBackfillJob(tx, organizationId, id)
          await recheckAdmin(tx, organizationId, userId, sessionId)
          await releaseBackfillBatch(tx, job, claim.token, now())
        }).catch(error => {
          // Revoked or removed actors leave the lease for expiry. No unscoped cleanup is needed.
          if (!(error instanceof HttpError) || ![401, 403, 404].includes(error.status)) throw error
        })
      }
    } finally {
      processing = false
    }
  }

  router.post('/embedding-backfills/:jobId/actions', byAccount, byWorkspace, async (request, response) => {
    const id = jobId(request)
    const parsed = actionBody.safeParse(request.body)
    if (!parsed.success) throw new HttpError(400, 'Invalid embedding backfill action.')
    const action = parsed.data
    if (action.action === 'advance' || action.action === 'retry') {
      await advance(request, response, id, action.action === 'retry')
      if (!response.destroyed) response.json({ job: await viewStatus(request, id) })
      return
    }
    const job = await asAdmin(request, async (tx, organizationId, userId, sessionId) => {
      await boundMutation(tx)
      const locked = await lockBackfillJob(tx, organizationId, id)
      await recheckAdmin(tx, organizationId, userId, sessionId)
      const checkedAt = now()
      const updated = action.action === 'approve' || action.action === 'skip'
        ? await decideBackfillItems(tx, locked, checkedAt, action, reviewTokensFor(userId, sessionId))
        : action.action === 'cancel'
          ? await cancelBackfill(tx, locked, checkedAt)
          : await prepareBackfillPage(tx, locked, checkedAt)
      return readBackfillStatus(tx, updated, checkedAt)
    })
    response.json({ job })
  })

  router.use((error: unknown, _request: Request, _response: Response, next: (error: unknown) => void) => {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2010' &&
      (error.meta?.code === '55P03' || error.meta?.code === '57014')) {
      return next(new HttpError(409, 'Embedding backfill is busy. Try again shortly.'))
    }
    next(error)
  })
  return router
}
