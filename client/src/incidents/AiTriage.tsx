import { useEffect, useState } from 'react'
import { DraftReview, type ResolutionDraft } from './DraftReview'
import { suggestTriage } from './suggestTriage'
import { api, ApiError } from '../lib/api'
import type { RequestTicket, SessionIdentity } from '../lib/requestScope'
import { useRequestScope } from '../lib/useRequestScope'
import type { ViewLocation } from '../lib/useRequestScope'
import { categories, labels, priorities } from './model'
import type { Category, Priority } from './model'

type Decision = 'ACCEPTED' | 'EDITED_ACCEPTED' | 'REJECTED'
type Review = { decision: Decision; acceptedValue: Category | Priority | null; reviewedAt: string }
type Details = {
  id: string; sourceVersion: number; createdAt: string; stale: boolean; review: Review | null
}
type Recommendation = Details & (
  { kind: 'CATEGORY'; suggestion: { category: Category; confidence: number; explanation: string; keywords: string[] } }
  | { kind: 'PRIORITY'; suggestion: {
    priority: Priority; confidence: number; explanation: string; potentialImpact: string; urgency: string
  } }
)
type Options = { scope: string; resolutionScope?: string; symptoms: string[]; impacts: string[]; version: number }
type Approval = { scope: string; symptom: string; impact: string; approved: true }
type Results = {
  approval?: Options | null
  recommendations: Recommendation[]; nextCursor: string | null; availability: 'available' | 'disabled' | 'approval_required'
}
type Props = {
  resolutionFieldId: string
  title: string; description: string
  path: string; version: number; route: ViewLocation; session: SessionIdentity; locked: boolean
  onSessionExpired: (session: SessionIdentity, error: unknown) => void
  onReload: () => void
}

const decisions: Record<Decision, string> = {
  ACCEPTED: 'Accepted', EDITED_ACCEPTED: 'Edited and accepted', REJECTED: 'Rejected',
}

function displayValue(value: Category | Priority) {
  return labels[value as Category] ?? value
}

function suggestedValue(item: Recommendation) {
  return item.kind === 'CATEGORY' ? item.suggestion.category : item.suggestion.priority
}

function decisionSummary(review: Review) {
  return decisions[review.decision] + (review.acceptedValue ? ' · ' + displayValue(review.acceptedValue) : '')
}

function ApprovalForm({ title, description, options, busy, onApprove, onDraft, hasPair }: {
  onDraft: (choice: Approval) => void; hasPair: boolean
  title: string; description: string
  options: Options; busy: boolean; onApprove: (choice: Approval) => void
}) {
  // The approval scope key remounts this form on incident, user or version changes.
  const [initial] = useState(() => suggestTriage(title, description, options))
  const [symptom, setSymptom] = useState(initial.symptom)
  const [impact, setImpact] = useState(initial.impact)
  const [draft, setDraft] = useState(hasPair)
  const [confirmed, setConfirmed] = useState(false)
  return <form onSubmit={event => {
    event.preventDefault()
    if (!confirmed || busy || !symptom || !impact) return
    setConfirmed(false)
    if (draft && options.resolutionScope) {
      onDraft({ scope: options.resolutionScope, symptom, impact, approved: true })
    } else if (!draft && !hasPair) {
      onApprove({ scope: options.scope, symptom, impact, approved: true })
    }
  }}>
    <fieldset disabled={busy}>
      <legend>Prepare a Gemini summary</legend>
      <p>Review the phrases below. Only these two phrases go to Gemini after approval.
        Incident text, comments, names and IDs stay in ResolveIQ.</p>
      <label>Request<select name="purpose" value={draft ? 'draft' : 'triage'} onChange={event => {
        setDraft(event.target.value === 'draft'); setConfirmed(false)
      }}>
        {!hasPair && <option value="triage">Category and priority</option>}
        {options.resolutionScope && <option value="draft">Troubleshooting and resolution draft</option>}
      </select></label>
      {draft && <p>Only you will see the draft. Generating it will not update the incident.</p>}
      <label>Symptom{initial.symptom && symptom === initial.symptom && <small> (suggested locally)</small>}
        <select name="symptom" required value={symptom} onChange={event => {
        setSymptom(event.target.value); setConfirmed(false)
      }}>
        <option value="">Choose a symptom</option>
        {options.symptoms.map(s => <option key={s}>{s}</option>)}
      </select></label>
      <label>Impact{initial.impact && impact === initial.impact && <small> (suggested locally)</small>}
        <select name="impact" required value={impact} onChange={event => {
        setImpact(event.target.value); setConfirmed(false)
      }}>
        <option value="">Choose the impact</option>
        {options.impacts.map(s => <option key={s}>{s}</option>)}
      </select></label>
      {symptom && impact && <>
        <p aria-live="polite"><strong>Gemini will receive</strong><br />{symptom}<br />{impact}</p>
        <p>Google may review or use free-tier inputs and outputs to improve its products.
          Skip AI if this summary is confidential. <a href="https://ai.google.dev/gemini-api/terms"
          target="_blank" rel="noreferrer">Gemini terms</a></p>
        <label className="ai-consent"><input type="checkbox" required checked={confirmed}
          onChange={event => setConfirmed(event.target.checked)} />
          I approve sharing these two phrases for {draft ? 'troubleshooting and a resolution draft' : 'category and priority'} and am eligible to use the Gemini free tier
          (18+, professional use in a supported region outside the EEA, UK and Switzerland).</label>
      </>}
      <button className="primary" disabled={!confirmed}>Approve and generate</button>
    </fieldset>
  </form>
}

export function AiTriage({ resolutionFieldId, title, description, path, version, route, session, locked, onSessionExpired, onReload }: Props) {
  const requests = useRequestScope(route, session.signal)
  const endpoint = path + '/ai/recommendations'
  const [draft, setDraft] = useState<ResolutionDraft>()
  const [results, setResults] = useState<Results>()
  const [loading, setLoading] = useState(true)
  const [action, setAction] = useState<'generate' | 'review'>()
  const [error, setError] = useState('')
  const [conflict, setConflict] = useState(false)
  const [generationFailed, setGenerationFailed] = useState(false)
  const [editing, setEditing] = useState<{ id: string; value: Category | Priority }>()
  const busy = locked || loading || !!action

  function report(error: unknown) {
    if (error instanceof ApiError && error.status === 401) {
      onSessionExpired(session, error)
      return
    }
    if (error instanceof ApiError && [403, 404, 409].includes(error.status)) { setDraft(undefined); setResults(undefined) }
    setConflict(error instanceof ApiError && error.status === 409)
    setError(error instanceof Error ? error.message : 'Could not load AI recommendations.')
  }

  function load(before?: string) {
    void requests.run('read', async request => {
      const result = await api<Results>(endpoint + (before ? '?before=' + encodeURIComponent(before) : ''), 'GET', undefined, request.signal)
      request.commit(() => setResults(previous => before && previous
        ? { ...result, recommendations: [...previous.recommendations, ...result.recommendations] } : result))
    }, {
      start() {
        setLoading(true)
        setError('')
        setConflict(false)
      },
      error: report,
      finish: () => setLoading(false),
    })
  }

  useEffect(() => { setAction(undefined); setGenerationFailed(false) }, [requests])

  useEffect(() => {
    setEditing(undefined)
    load()
    return () => requests.cancel('read')
  }, [endpoint, requests, version])

  function perform(kind: 'generate' | 'review', work: (request: RequestTicket) => Promise<void>) {
    if (busy) return
    void requests.run('mutation', work, {
      start() {
        requests.cancel('read')
        setLoading(false)
        setAction(kind)
        setGenerationFailed(false)
        setError('')
        setConflict(false)
      },
      error(error) {
        setGenerationFailed(kind === 'generate')
        report(error)
      },
      finish: () => setAction(undefined),
    })
  }

  function generate(approval?: Approval) {
    perform('generate', async request => {
      const result = await api<Results>(endpoint, 'POST', { version, approval }, request.signal)
      request.commit(() => { setResults(result); setEditing(undefined) })
    })
  }

  function generateDraft(approval: Approval) {
    perform('generate', async request => {
      const result = await api<{ version: number; draft: ResolutionDraft }>(
        path + '/ai/resolution-draft', 'POST', { version, approval }, request.signal,
      )
      if (result.version !== version) throw new ApiError(409, 'Reload this incident.')
      request.commit(() => setDraft(result.draft))
    })
  }

  function review(item: Recommendation, decision: Decision, value?: Category | Priority) {
    perform('review', async request => {
      const result = await api<{ recommendation: Recommendation }>(
        endpoint + '/' + item.id + '/review', 'POST', { decision, version, ...(value && { value }) }, request.signal,
      )
      request.commit(() => {
        setResults(previous => previous && ({
          ...previous,
          recommendations: previous.recommendations.map(saved => saved.id === item.id ? result.recommendation : saved),
        }))
        setEditing(undefined)
        if (decision !== 'REJECTED') onReload()
      })
    })
  }

  const latest = (['CATEGORY', 'PRIORITY'] as const).flatMap(kind =>
    results?.recommendations.find(item => item.kind === kind) ?? [],
  )
  const hasPair = latest.some(item => item.sourceVersion === version)
  const older = results?.recommendations.filter(item => !latest.some(recent => recent.id === item.id)) ?? []

  return <section className="ai-triage" aria-labelledby="ai-triage-heading">
    <div className="incident-heading">
      <h3 id="ai-triage-heading">AI recommendations</h3>
      {results?.availability === 'available' && <button type="button" disabled={busy}
        onClick={() => generate()}>{action === 'generate' ? 'Generating…' : 'Generate recommendations'}</button>}
    </div>
    {results?.availability === 'disabled' && <p className="muted">AI generation is disabled.</p>}
    {results?.availability === 'approval_required' && results.approval?.version === version &&
      (draft
        ? <DraftReview draft={draft} busy={busy || conflict} resolutionFieldId={resolutionFieldId}
          onDismiss={() => setDraft(undefined)} />
        : (!hasPair || results.approval.resolutionScope) &&
          <ApprovalForm key={results.approval.scope + hasPair} title={title} description={description}
            options={results.approval} busy={busy || conflict} hasPair={hasPair} onApprove={generate} onDraft={generateDraft} />)}
    {results?.availability === 'approval_required' && !results.approval && !hasPair &&
      <p className="muted">A workspace admin must approve a summary before Gemini can generate drafts.</p>}
    {action === 'generate' && results?.approval && <p role="status">Generating suggestions…</p>}
    {loading && <p role="status">Loading recommendations…</p>}
    {action === 'review' && <p role="status">Saving review…</p>}
    {error && <div role="alert" className="notice">{error}{' '}
      {conflict ? <button type="button" disabled={busy} onClick={() => { onReload(); load() }}>Reload incident</button>
        : generationFailed && results?.availability === 'available'
          ? <button type="button" disabled={busy} onClick={() => generate()}>Retry generation</button>
          : <button type="button" disabled={busy} onClick={() => load()}>Reload recommendations</button>}
    </div>}
    {!latest.length && results?.availability === 'available' && !loading && <p className="muted">
      Generate a category and priority draft to review.
    </p>}
    {latest.length > 0 && <div className="ai-triage-grid">
      {latest.map(item => <article className="panel" key={item.id}>
        <h4>{item.kind === 'CATEGORY' ? 'Category' : 'Priority'} · {displayValue(suggestedValue(item))}</h4>
        <p className="muted">{Math.round(item.suggestion.confidence * 100)}% model confidence</p>
        <p className="incident-text">{item.suggestion.explanation}</p>
        {item.kind === 'CATEGORY'
          ? <p>Keywords · {item.suggestion.keywords.join(', ')}</p>
          : <><p>Potential impact · {item.suggestion.potentialImpact}</p><p>Urgency · {item.suggestion.urgency.toLowerCase()}</p></>}
        {item.review ? <p role="status">{decisionSummary(item.review)}</p> : <>
          {item.stale && <p className="muted">Outdated recommendation. Generate a new draft to apply a value.</p>}
          {editing?.id === item.id && <label>Edited value<select value={editing.value} disabled={busy}
            onChange={event => setEditing({ id: item.id, value: event.target.value as Category | Priority })}>
            {(item.kind === 'CATEGORY' ? categories : priorities).map(value =>
              <option key={value} value={value}>{displayValue(value)}</option>)}
          </select></label>}
          <div className="ai-triage-actions">
            {editing?.id === item.id
              ? <><button type="button" className="primary" disabled={busy || item.stale}
                onClick={() => review(item, 'EDITED_ACCEPTED', editing.value)}>Accept edited value</button>
                <button type="button" disabled={busy} onClick={() => setEditing(undefined)}>Cancel edit</button></>
              : <><button type="button" className="primary" disabled={busy || item.stale}
                onClick={() => review(item, 'ACCEPTED')}>Accept</button>
                <button type="button" disabled={busy || item.stale}
                  onClick={() => setEditing({ id: item.id, value: suggestedValue(item) })}>Edit</button></>}
            <button type="button" disabled={busy} onClick={() => review(item, 'REJECTED')}>Reject</button>
          </div>
        </>}
      </article>)}
    </div>}
    {older.length > 0 && <details>
      <summary>Earlier recommendations</summary>
      <ul className="incident-list">{older.map(item => <li key={item.id}>
        {item.kind === 'CATEGORY' ? 'Category' : 'Priority'} · {displayValue(suggestedValue(item))} · {item.review ? decisionSummary(item.review) : 'Unreviewed'}
        <small>{new Date(item.review?.reviewedAt ?? item.createdAt).toLocaleString()}</small>
      </li>)}</ul>
    </details>}
    {results?.nextCursor && <button type="button" disabled={busy}
      onClick={() => load(results.nextCursor ?? undefined)}>Load older recommendations</button>}
  </section>
}
