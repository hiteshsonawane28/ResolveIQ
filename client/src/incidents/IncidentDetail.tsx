import { useEffect, useId, useState } from 'react'
import type { FormEvent } from 'react'
import { api, ApiError } from '../lib/api'
import type { RequestTicket, SessionIdentity } from '../lib/requestScope'
import { useRequestScope } from '../lib/useRequestScope'
import type { ViewLocation } from '../lib/useRequestScope'
import { loadIncident, postIncidentComment, readActivity, saveIncident } from './requests'
import { AiTriage } from './AiTriage'
import { SimilarIncidents } from './SimilarIncidents'
import { categories, labels, priorities, transitions } from './model'
import type { Assignee, Comment, Incident, IncidentEvent, Status, Timeline } from './model'

const eventNames: Record<string, string> = {
  CREATED: 'Incident created', STATUS_CHANGED: 'Status changed', DETAILS_CHANGED: 'Details updated',
  CLASSIFICATION_CHANGED: 'Classification updated', ASSIGNMENT_CHANGED: 'Assignment changed',
  COMMENT_ADDED: 'Reply added', INTERNAL_NOTE_ADDED: 'Internal note added',
}

const emptyActivity: Timeline = { comments: [], events: [], commentCursor: null, eventCursor: null }

type Props = {
  path: string; back: string; role: string; assignees: Assignee[]
  route: ViewLocation; session: SessionIdentity
  onSessionExpired: (identity: SessionIdentity, error: unknown) => void
}

function statusName(value: string | null | undefined) {
  return value && value in transitions ? labels[value as Status] : ''
}

function when(time: string) {
  return new Date(time).toLocaleString()
}

export function IncidentDetail({ path, back, role, assignees, route, session, onSessionExpired }: Props) {
  const staff = role !== 'REPORTER'
  const requests = useRequestScope(route, session.signal)
  const resolutionHint = useId()
  const [incident, setIncident] = useState<Incident>()
  const [status, setStatus] = useState<Status>()
  const [activity, setActivity] = useState<Timeline>(emptyActivity)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [conflict, setConflict] = useState(false)
  const [loading, setLoading] = useState(true)
  const [refreshed, setRefreshed] = useState(false)

  function assigneeName(id: string | null | undefined) {
    if (!id) return 'Unassigned'
    return assignees.find(person => person.id === id)?.displayName ?? 'Former assignee'
  }

  function report(error: unknown) {
    if (error instanceof ApiError && error.status === 401) onSessionExpired(session, error)
    else if (error instanceof ApiError && (error.status === 403 || error.status === 404)) {
      setIncident(undefined)
      setStatus(undefined)
      setActivity(emptyActivity)
      setConflict(false)
      setError('Access to this incident is unavailable.')
    } else setError(error instanceof Error ? error.message : 'Could not complete the request.')
  }

  function reloadIncident(announceRefresh = false) {
    void requests.run('detail', request => loadIncident(request, path, (record, timeline) => {
      setIncident(record)
      setStatus(record.status)
      setActivity(timeline)
      setConflict(false)
      setError('')
      setRefreshed(announceRefresh)
    }), {
      start() { setLoading(true); setBusy(false); setRefreshed(false) },
      error: report,
      finish: () => setLoading(false),
    })
  }

  useEffect(() => {
    reloadIncident()
    return () => requests.cancel('detail')
  }, [path, requests])

  function act(work: (request: RequestTicket) => Promise<void>) {
    if (loading) return
    void requests.run('detail', work, {
      start() { setError(''); setBusy(true); setRefreshed(false) },
      error: report,
      finish: () => setBusy(false),
    })
  }

  async function refreshActivity(request: RequestTicket) {
    if (!request.isCurrent()) return
    const timeline = await readActivity(path, request.signal)
    request.commit(() => setActivity(timeline))
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!incident || conflict) return
    const form = new FormData(event.currentTarget)
    const patch = { ...Object.fromEntries(form), assigneeId: form.get('assigneeId') || null, version: incident.version }
    act(async request => {
      await saveIncident(request, path, patch, saved => {
        setIncident(saved)
        setStatus(saved.status)
      }, () => setConflict(true))
      await refreshActivity(request)
    })
  }

  function comment(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = event.currentTarget
    const body = Object.fromEntries(new FormData(form))
    act(async request => {
      await postIncidentComment(request, path, body, () => form.reset())
      await refreshActivity(request)
    })
  }

  function more(kind: 'comments' | 'events') {
    const cursor = kind === 'comments' ? activity.commentCursor : activity.eventCursor
    if (!cursor) return
    act(async request => {
      const url = path + '/' + kind + '?before=' + encodeURIComponent(cursor)
      if (kind === 'comments') {
        const result = await api<{ comments: Comment[]; nextCursor: string | null }>(url, 'GET', undefined, request.signal)
        request.commit(() => setActivity(current => ({
          ...current, comments: [...current.comments, ...result.comments], commentCursor: result.nextCursor,
        })))
      } else {
        const result = await api<{ events: IncidentEvent[]; nextCursor: string | null }>(url, 'GET', undefined, request.signal)
        request.commit(() => setActivity(current => ({
          ...current, events: [...current.events, ...result.events], eventCursor: result.nextCursor,
        })))
      }
    })
  }

  return <section className="panel incident-desk">
    <a href={back}>Back to incidents</a>
    {error && <p role="alert" className="notice">{error} {(conflict || !incident) &&
      <button disabled={busy || loading} onClick={() => reloadIncident()}>Reload incident</button>}</p>}
    {!incident && !error && <p role="status">Loading incident…</p>}
    {incident && <>
      <p className="incident-number">{incident.number}</p>
      <h2>{incident.title}</h2>
      <p className="muted">{labels[incident.status]} · {incident.priority} · {labels[incident.category]}</p>
      {!staff && <>
        <button type="button" disabled={busy || loading} onClick={() => reloadIncident(true)}>Refresh incident</button>
        {(loading || refreshed) && <p role="status">{loading ? 'Refreshing incident…' : 'Incident refreshed.'}</p>}
      </>}
      <p className="incident-text">{incident.description}</p>
      {incident.resolution && <><h3>Resolution</h3><p className="incident-text">{incident.resolution}</p></>}
      {staff && <form key={incident.version} onSubmit={event => void save(event)}>
        <h3>Manage incident</h3>
        <fieldset disabled={busy || loading || conflict}>
          <label>Title<input name="title" defaultValue={incident.title} required maxLength={160} /></label>
          <label>Description<textarea name="description" defaultValue={incident.description} required maxLength={4000} rows={3} /></label>
          <div className="incident-filters">
            <label>Priority<select name="priority" defaultValue={incident.priority}>
              {priorities.map(priority => <option key={priority}>{priority}</option>)}
            </select></label>
            <label>Category<select name="category" defaultValue={incident.category}>
              {categories.map(category => <option key={category} value={category}>{labels[category]}</option>)}
            </select></label>
            <label>Assignee<select name="assigneeId" defaultValue={incident.assigneeId ?? ''}>
              <option value="">Unassigned</option>
              {incident.assigneeId && !assignees.some(person => person.id === incident.assigneeId) &&
                <option value={incident.assigneeId}>Current assignee</option>}
              {assignees.map(person => <option key={person.id} value={person.id}>{person.displayName}</option>)}
            </select></label>
            <label>Status<select name="status" value={status} onChange={event => setStatus(event.target.value as Status)}>
              <option value={incident.status}>{labels[incident.status]}</option>
              {transitions[incident.status].map(next => <option key={next} value={next}>{labels[next]}</option>)}
            </select></label>
          </div>
          {status === 'RESOLVED' && incident.status !== 'RESOLVED' &&
            <label>Reporter-visible resolution
              <textarea id={resolutionHint + "-field"} name="resolution" required maxLength={2000} aria-describedby={resolutionHint} />
              <small id={resolutionHint} className="muted">The Reporter can see this summary.</small>
            </label>}
          {status === 'IN_PROGRESS' && ['RESOLVED', 'CLOSED'].includes(incident.status) &&
            <label>Reopening reason<textarea name="reason" required maxLength={1000} /></label>}
          <button>Save changes</button>
        </fieldset>
      </form>}
      {staff && <AiTriage key={incident.id + ':' + incident.version} resolutionFieldId={resolutionHint + '-field'} title={incident.title} description={incident.description}
        path={path} version={incident.version} route={route} session={session}
        locked={busy || loading || conflict} onSessionExpired={onSessionExpired} onReload={reloadIncident} />}
      <SimilarIncidents role={role} path={path} back={back} route={route} session={session}
        onSessionExpired={onSessionExpired} />
      <div className="incident-activity">
        <section>
          <h3>Conversation</h3>
          <form onSubmit={comment}>
            <fieldset disabled={busy || loading}>
              {staff && <label>Visibility<select name="visibility">
                <option value="PUBLIC">Reply to reporter</option><option value="INTERNAL">Internal note</option>
              </select></label>}
              <label>Message<textarea name="body" rows={3} maxLength={4000} required /></label>
              <button className="primary">Post message</button>
            </fieldset>
          </form>
          {!activity.comments.length && <p className="muted">No messages yet.</p>}
          <ul className="incident-list">{activity.comments.map(item => <li key={item.id}>
            <small>{item.visibility === 'INTERNAL' ? 'Internal note · ' : ''}{when(item.createdAt)}</small>
            <p className="incident-text">{item.body}</p>
          </li>)}</ul>
          {activity.commentCursor && <button disabled={busy || loading} onClick={() => more('comments')}>Older messages</button>}
        </section>
        <section>
          <h3>Activity</h3>
          <ul className="incident-list">{activity.events.map(item => <li key={item.id}>
            <strong>{eventNames[item.type] ?? 'Incident updated'}</strong>
            <small>{when(item.createdAt)}</small>
            {item.type === 'STATUS_CHANGED' && <p>{statusName(item.details.from)} → {statusName(item.details.to)}</p>}
            {item.type === 'ASSIGNMENT_CHANGED' && <p>{assigneeName(item.details.from)} → {assigneeName(item.details.to)}</p>}
            {item.details.priority && item.details.priority.from !== item.details.priority.to &&
              <p>Priority {item.details.priority.from} → {item.details.priority.to}</p>}
            {item.details.category && item.details.category.from !== item.details.category.to &&
              <p>Category {labels[item.details.category.from]} → {labels[item.details.category.to]}</p>}
            {item.details.reason && <p className="incident-text">{item.details.reason}</p>}
            {item.details.resolution && <p className="incident-text">{item.details.resolution}</p>}
          </li>)}</ul>
          {activity.eventCursor && <button disabled={busy || loading} onClick={() => more('events')}>Older activity</button>}
        </section>
      </div>
    </>}
  </section>
}
