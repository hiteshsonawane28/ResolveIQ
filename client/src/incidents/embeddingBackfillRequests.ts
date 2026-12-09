import { api, ApiError } from '../lib/api.ts'
import type { createRequestScope } from '../lib/requestScope.ts'

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const jobStates = ['OPEN', 'COMPLETED', 'CANCELLED', 'EXPIRED'] as const
const itemStates = ['REVIEW', 'APPROVED', 'NEEDS_REVIEW', 'CURRENT', 'REFRESHED', 'FAILED', 'SKIPPED'] as const
const failureCodes = ['PROVIDER_UNAVAILABLE', 'INVALID_RESPONSE'] as const

export type BackfillJob = {
  id: string
  state: typeof jobStates[number]
  scanned: number
  scanComplete: boolean
  canContinue: boolean
  running: boolean
  retryWaiting: number
  counts: Partial<Record<typeof itemStates[number], number>>
  failures: { code: typeof failureCodes[number]; count: number }[]
}

type Approval = { incidentId: string; reviewToken: string }
export type BackfillReviewItem = { incidentId: string; number: string } & (
  { changed: true } | { changed: false; title: string; description: string; reviewToken: string }
)

export type BackfillCommand =
  | { action: 'discover' }
  | { action: 'start'; continueFromJobId?: string }
  | { action: 'refresh' | 'prepare' | 'advance' | 'retry' | 'cancel'; jobId: string }
  | { action: 'approve'; jobId: string; items: Approval[] }
  | { action: 'skip'; jobId: string; incidentIds: string[] }

export type BackfillState = { job?: BackfillJob; review: BackfillReviewItem[]; pending: boolean; error: string; discovered: boolean }

export const initialBackfillState: BackfillState = { review: [], pending: false, error: '', discovered: false }

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 250
}

function readJob(result: { job?: unknown } | null | undefined, expectedId?: string): BackfillJob {
  if (!result?.job || typeof result.job !== 'object') throw new Error('Invalid backfill job.')
  const { id, state, scanned, scanComplete, canContinue, running, retryWaiting, counts, failures } = result.job as Partial<BackfillJob>
  if (typeof id !== 'string' || !uuid.test(id) || (expectedId !== undefined && id !== expectedId) ||
      state === undefined || !jobStates.includes(state) || !isCount(scanned) || !isCount(retryWaiting) ||
      typeof scanComplete !== 'boolean' || typeof canContinue !== 'boolean' || typeof running !== 'boolean' ||
      !counts || typeof counts !== 'object' || Array.isArray(counts) || !Array.isArray(failures)) {
    throw new Error('Invalid backfill job.')
  }
  const allowedCounts: BackfillJob['counts'] = {}
  for (const key of itemStates) {
    if (counts[key] === undefined) continue
    if (!isCount(counts[key])) throw new Error('Invalid backfill count.')
    allowedCounts[key] = counts[key]
  }
  const allowedFailures = failures.flatMap(failure => failure && failureCodes.includes(failure.code) && isCount(failure.count)
    ? [{ code: failure.code, count: failure.count }] : [])
  return { id, state, scanned, scanComplete, canContinue, running, retryWaiting, counts: allowedCounts, failures: allowedFailures }
}

function readReview(result: { items?: unknown } | null | undefined): BackfillReviewItem[] {
  if (!Array.isArray(result?.items) || result.items.length > 10) throw new Error('Invalid review batch.')
  const seen = new Set<string>()
  return result.items.map(value => {
    if (!value || typeof value !== 'object') throw new Error('Invalid review item.')
    const { incidentId, number, changed, title, description, reviewToken } = value
    if (typeof incidentId !== 'string' || !uuid.test(incidentId) || seen.has(incidentId) ||
        typeof number !== 'string' || !/^INC-\d{4,}$/.test(number)) throw new Error('Invalid review item.')
    seen.add(incidentId)
    if (changed === true) return { incidentId, number, changed }
    if (changed !== false || typeof title !== 'string' || typeof description !== 'string' ||
        typeof reviewToken !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(reviewToken)) throw new Error('Invalid review item.')
    return { incidentId, number, changed, title, description, reviewToken }
  })
}

function backfillError(status: number | undefined, action: BackfillCommand['action']) {
  switch (status) {
    case 403: return 'Workspace Admin access is required to manage backfill.'
    case 404: return 'This backfill or review item is no longer available. Start or resume the workspace backfill.'
    case 409: return action === 'approve'
      ? 'The review or job is no longer current. Refresh its status, then prepare and review the current text again.'
      : action === 'start' ? 'The workspace backfill changed. Check for a saved backfill before trying again.'
        : 'The backfill changed or is busy. Refresh its status before trying again.'
    case 429: return 'Backfill is busy or has reached its request limit. Wait before trying again.'
    default: return 'Could not complete the backfill request. Refresh its status before trying again.'
  }
}

export function runEmbeddingBackfill(
  requests: ReturnType<typeof createRequestScope>, workspaceId: string, command: BackfillCommand,
  update: (patch: Partial<BackfillState>) => void, onSessionExpired: (error: ApiError) => void,
) {
  return requests.run('embedding-backfill', async request => {
    if (!uuid.test(workspaceId)) throw new Error('Invalid workspace.')
    const base = `/workspaces/${workspaceId}/embedding-backfills`
    let job: BackfillJob
    if (command.action === 'discover') {
      const recovered = await api<{ job: unknown }>(base + '/recovery', 'GET', undefined, request.signal)
      if (recovered?.job === null) {
        request.commit(() => update({ job: undefined, discovered: true }))
        return
      }
      job = readJob(recovered)
      if (job.state !== 'OPEN' && !(job.state === 'COMPLETED' && job.canContinue)) throw new Error('Invalid backfill recovery.')
    } else if (command.action === 'start') {
      const body = command.continueFromJobId ? { continueFromJobId: command.continueFromJobId } : {}
      job = readJob(await api(base, 'POST', body, request.signal))
    } else {
      const { jobId, ...body } = command
      if (!uuid.test(jobId)) throw new Error('Invalid backfill job.')
      const path = `${base}/${jobId}`
      job = readJob(command.action === 'refresh'
        ? await api(path, 'GET', undefined, request.signal)
        : await api(path + '/actions', 'POST', body, request.signal), jobId)
    }
    request.commit(() => update({ job, discovered: true }))
    if (request.isCurrent() && job.state === 'OPEN' && (job.counts.REVIEW || job.counts.NEEDS_REVIEW)) {
      const review = readReview(await api(`${base}/${job.id}/review`, 'GET', undefined, request.signal))
      request.commit(() => update({ review }))
    }
  }, {
    start: () => update({ pending: true, error: '', review: [], ...(command.action === 'discover' && { job: undefined, discovered: false }) }),
    error(error) {
      const status = error instanceof ApiError ? error.status : undefined
      if (status === 401) {
        update({ job: undefined, review: [], pending: false, discovered: false })
        onSessionExpired(new ApiError(401, 'Sign in to continue.'))
      } else if (!(error instanceof Error && error.name === 'AbortError')) {
        const recoverAgain = status === 403 || status === 404 || (status === 409 && command.action === 'start')
        update({ ...(recoverAgain && { job: undefined, discovered: false }), error: backfillError(status, command.action) })
      }
    },
    finish: () => update({ pending: false }),
  })
}
