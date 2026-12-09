import { useEffect, useId, useRef, useState } from 'react'
import type { SessionIdentity } from '../lib/requestScope'
import { useRequestScope } from '../lib/useRequestScope'
import type { ViewLocation } from '../lib/useRequestScope'
import { initialBackfillState, runEmbeddingBackfill } from './embeddingBackfillRequests'
import type { BackfillCommand, BackfillState } from './embeddingBackfillRequests'

type PanelProps = {
  workspaceId: string
  route: ViewLocation
  session: SessionIdentity
  onSessionExpired: (identity: SessionIdentity, error: unknown) => void
}

const statusLabels = { OPEN: 'Open', COMPLETED: 'Completed', CANCELLED: 'Cancelled', EXPIRED: 'Expired' } as const
const progressLabels = {
  REVIEW: 'Awaiting review', NEEDS_REVIEW: 'Review again', APPROVED: 'Approved', REFRESHED: 'Embeddings refreshed',
  CURRENT: 'Already current', FAILED: 'Failed', SKIPPED: 'Skipped',
} as const
const progressStates = ['REVIEW', 'NEEDS_REVIEW', 'APPROVED', 'REFRESHED', 'CURRENT', 'FAILED', 'SKIPPED'] as const
const failureLabels = { PROVIDER_UNAVAILABLE: 'Mock unavailable after retrying', INVALID_RESPONSE: 'Invalid embedding output' } as const

export function EmbeddingBackfill({ role, ...props }: PanelProps & { role: string }) {
  if (role !== 'ADMIN') return null
  return <EmbeddingBackfillPanel key={`${props.session.generation}:${props.workspaceId}`} {...props} />
}

function EmbeddingBackfillPanel(props: PanelProps) {
  const [open, setOpen] = useState(false)
  return <details className="panel embedding-backfill" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>Embedding backfill</summary>
    {open && <EmbeddingBackfillControls {...props} />}
  </details>
}

function EmbeddingBackfillControls({ workspaceId, route, session, onSessionExpired }: PanelProps) {
  const requests = useRequestScope(route, session.signal)
  const [current, setCurrent] = useState<{ requests: typeof requests; state: BackfillState }>()
  const [selected, setSelected] = useState<string[]>([])
  const [confirmCancel, setConfirmCancel] = useState(false)
  const state = current?.requests === requests ? current.state : initialBackfillState

  function send(command: BackfillCommand) {
    void runEmbeddingBackfill(requests, workspaceId, command, patch => {
      if (patch.review) setSelected([])
      if (patch.pending) setConfirmCancel(false)
      setCurrent(previous => ({ requests, state: { ...(previous?.requests === requests ? previous.state : initialBackfillState), ...patch } }))
    }, error => onSessionExpired(session, error))
  }

  useEffect(() => {
    send({ action: 'discover' })
  }, [requests, workspaceId])

  return <EmbeddingBackfillView state={state} selected={selected} confirmCancel={confirmCancel} onConfirmCancel={setConfirmCancel}
    onSelect={(id, checked) => setSelected(previous => checked ? [...previous, id] : previous.filter(item => item !== id))}
    onCommand={send} />
}

export function EmbeddingBackfillView({ state, selected, confirmCancel, onSelect, onConfirmCancel, onCommand }: {
  state: BackfillState
  selected: string[]
  confirmCancel: boolean
  onSelect: (id: string, checked: boolean) => void
  onConfirmCancel: (confirm: boolean) => void
  onCommand: (command: BackfillCommand) => void
}) {
  const { job, review, pending, error, discovered } = state
  const selectedRows = review.filter(item => selected.includes(item.incidentId))
  const approvals = selectedRows.flatMap(item => item.changed ? [] : [{ incidentId: item.incidentId, reviewToken: item.reviewToken }])
  const selectionId = useId()
  const statusRef = useRef<HTMLParagraphElement>(null)
  const readyToFinish = job?.scanComplete && !job.counts.REVIEW && !job.counts.NEEDS_REVIEW && !job.counts.APPROVED

  function start(button: HTMLButtonElement, continueFromJobId?: string) {
    // The initiating button can be disabled or removed on the next render.
    if (document.activeElement === button) statusRef.current?.focus()
    onCommand({ action: 'start', continueFromJobId })
  }

  return <div className="backfill-body">
    <p className="muted">Review incident titles and descriptions to add them to Similar Incident Search. Backfill uses the local mock.</p>
    <p ref={statusRef} tabIndex={-1} role="status" aria-label="Backfill status" className="backfill-status">
      {pending ? 'Updating backfill…' : job ? `${statusLabels[job.state]} · ${job.scanned} incidents scanned`
        : discovered ? 'No saved backfill to resume.' : 'Check for a saved backfill.'}
    </p>
    {error && <p role="alert" className="notice">{error}</p>}
    {!job ? <button type="button" className="primary" disabled={pending}
      onClick={event => discovered ? start(event.currentTarget) : onCommand({ action: 'discover' })}>
      {discovered ? 'Start new sweep' : 'Check for saved backfill'}
    </button> : <>
      <dl className="backfill-progress">
        {progressStates.map(progress => <div key={progress}>
          <dt>{progressLabels[progress]}</dt><dd>{job.counts[progress] ?? 0}</dd>
        </div>)}
      </dl>
      {job.failures.length > 0 && <ul className="backfill-outcomes muted">
        {job.failures.map(failure => <li key={failure.code}>{failureLabels[failure.code]} ({failure.count})</li>)}
      </ul>}
      {job.running && <p className="muted">A batch is running. Refresh status before starting another.</p>}
      {job.state === 'OPEN' && job.retryWaiting > 0 &&
        <p className="muted">{job.retryWaiting} {job.retryWaiting === 1 ? 'item is' : 'items are'} waiting to retry. Wait, then refresh the job.</p>}
      {job.state === 'OPEN' && !job.running && job.scanComplete && review.length === 0 && !job.counts.APPROVED &&
        <p className="muted">No approved incidents are waiting to process.</p>}
      <fieldset disabled={pending} className="backfill-actions" aria-label="Backfill controls">
        <button type="button" onClick={() => onCommand({ action: 'refresh', jobId: job.id })}>Refresh status</button>
        {job.state === 'OPEN' ? <>
          {(!job.scanComplete || !!job.counts.NEEDS_REVIEW || review.some(item => item.changed)) &&
            <button type="button" disabled={job.running} onClick={() => onCommand({ action: 'prepare', jobId: job.id })}>Prepare review batch</button>}
          {!!job.counts.APPROVED && <>
            <button type="button" className="primary" disabled={job.running}
              onClick={() => onCommand({ action: 'advance', jobId: job.id })}>Process approved batch</button>
            <button type="button" disabled={job.running}
              onClick={() => onCommand({ action: 'retry', jobId: job.id })}>Retry due items</button>
          </>}
          {readyToFinish && <button type="button" disabled={job.running}
            onClick={() => onCommand({ action: 'advance', jobId: job.id })}>Finish backfill</button>}
          <button type="button" onClick={() => onConfirmCancel(true)} disabled={confirmCancel}>Cancel backfill</button>
        </> : <>
          {job.canContinue ? <button type="button" className="primary"
            onClick={event => start(event.currentTarget, job.id)}>Continue remaining incidents</button>
            : <button type="button" onClick={() => onCommand({ action: 'discover' })}>Check for saved backfill</button>}
        </>}
      </fieldset>
      {job.state === 'OPEN' && confirmCancel && <div className="notice backfill-confirm" role="group" aria-label="Confirm cancellation">
        <p>Cancel this job? Embeddings already saved will remain available for search.</p>
        <div className="backfill-actions">
          <button type="button" disabled={pending} onClick={() => onCommand({ action: 'cancel', jobId: job.id })}>Confirm cancellation</button>
          <button type="button" disabled={pending} onClick={() => onConfirmCancel(false)}>Keep job</button>
        </div>
      </div>}
      {job.state === 'OPEN' && review.length > 0 && <fieldset className="backfill-review" disabled={pending || job.running}>
        <legend>Review incident text</legend>
        <p id={selectionId} className="muted">Select only incidents whose displayed title and description you approve.</p>
        <ul className="incident-list">
          {review.map(item => <li key={item.incidentId}>
            <label className="backfill-selection">
              <input type="checkbox" checked={selected.includes(item.incidentId)} aria-describedby={selectionId}
                onChange={event => onSelect(item.incidentId, event.target.checked)} />
              <span>Select {item.number}</span>
            </label>
            {item.changed ? <p className="muted">Text changed. Prepare the batch again to review the current text.</p> : <>
              <strong>{item.title}</strong><p className="incident-text">{item.description}</p>
            </>}
          </li>)}
        </ul>
        <div className="backfill-actions">
          <button type="button" className="primary" disabled={approvals.length === 0 || approvals.length !== selectedRows.length}
            onClick={() => onCommand({ action: 'approve', jobId: job.id, items: approvals })}>Approve selected text</button>
          <button type="button" disabled={selectedRows.length === 0}
            onClick={() => onCommand({ action: 'skip', jobId: job.id, incidentIds: selectedRows.map(item => item.incidentId) })}>Skip selected</button>
        </div>
      </fieldset>}
    </>}
  </div>
}
