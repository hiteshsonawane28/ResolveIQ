import { useEffect, useState } from 'react'
import type { FormEvent } from 'react'
import { api, ApiError } from '../lib/api'
import { categories, labels, priorities, transitions } from './model'
import type { Assignee, Comment, Incident, IncidentEvent, Status, Timeline } from './model'

const eventNames: Record<string, string> = {
  CREATED: 'Incident created', STATUS_CHANGED: 'Status changed', DETAILS_CHANGED: 'Details updated',
  CLASSIFICATION_CHANGED: 'Classification updated', ASSIGNMENT_CHANGED: 'Assignment changed',
  COMMENT_ADDED: 'Reply added', INTERNAL_NOTE_ADDED: 'Internal note added',
}

type Props = {
  path: string; back: string; staff: boolean; assignees: Assignee[]
  onSessionExpired: (error: unknown) => void
}

function statusName(value: string | null | undefined) {
  return value && value in transitions ? labels[value as Status] : ''
}

function when(time: string) {
  return new Date(time).toLocaleString()
}

export function IncidentDetail({ path, back, staff, assignees, onSessionExpired }: Props) {
  const [incident, setIncident] = useState<Incident>()
  const [status, setStatus] = useState<Status>()
  const [activity, setActivity] = useState<Timeline>({ comments: [], events: [], commentCursor: null, eventCursor: null })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [conflict, setConflict] = useState(false)
  const [reload, setReload] = useState(0)

  function assigneeName(id: string | null | undefined) {
    if (!id) return 'Unassigned'
    return assignees.find(person => person.id === id)?.displayName ?? 'Former assignee'
  }

  function report(error: unknown) {
    if (error instanceof ApiError && error.status === 401) onSessionExpired(error)
    else setError(error instanceof Error ? error.message : 'Could not complete the request.')
  }

  async function readActivity() {
    const [comments, events] = await Promise.all([
      api<{ comments: Comment[]; nextCursor: string | null }>(path + '/comments'),
      api<{ events: IncidentEvent[]; nextCursor: string | null }>(path + '/events'),
    ])
    return { comments: comments.comments, events: events.events, commentCursor: comments.nextCursor, eventCursor: events.nextCursor }
  }

  useEffect(() => {
    let mounted = true
    Promise.all([api<{ incident: Incident }>(path), readActivity()]).then(([record, timeline]) => {
      if (!mounted) return
      setIncident(record.incident)
      setStatus(record.incident.status)
      setActivity(timeline)
      setConflict(false)
      setError('')
    }).catch(error => { if (mounted) report(error) })
    return () => { mounted = false }
  }, [path, reload])

  async function act(work: () => Promise<void>) {
    setError('')
    setBusy(true)
    try { await work() }
    catch (error) { report(error) }
    finally { setBusy(false) }
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!incident || conflict) return
    const form = new FormData(event.currentTarget)
    const patch = { ...Object.fromEntries(form), assigneeId: form.get('assigneeId') || null, version: incident.version }
    await act(async () => {
      try {
        const { incident: saved } = await api<{ incident: Incident }>(path, 'PATCH', patch)
        setIncident(saved)
        setStatus(saved.status)
      } catch (error) {
        if (error instanceof ApiError && error.status === 409) setConflict(true)
        throw error
      }
      setActivity(await readActivity())
    })
  }

  function comment(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = event.currentTarget
    const body = Object.fromEntries(new FormData(form))
    void act(async () => {
      await api(path + '/comments', 'POST', body)
      form.reset()
      setActivity(await readActivity())
    })
  }

  function more(kind: 'comments' | 'events') {
    const cursor = kind === 'comments' ? activity.commentCursor : activity.eventCursor
    if (!cursor) return
    void act(async () => {
      const url = path + '/' + kind + '?before=' + encodeURIComponent(cursor)
      if (kind === 'comments') {
        const result = await api<{ comments: Comment[]; nextCursor: string | null }>(url)
        setActivity(current => ({ ...current, comments: [...current.comments, ...result.comments], commentCursor: result.nextCursor }))
      } else {
        const result = await api<{ events: IncidentEvent[]; nextCursor: string | null }>(url)
        setActivity(current => ({ ...current, events: [...current.events, ...result.events], eventCursor: result.nextCursor }))
      }
    })
  }

  return <section className="panel incident-desk">
    <a href={back}>Back to incidents</a>
    {error && <p role="alert" className="notice">{error} {(conflict || !incident) &&
      <button disabled={busy} onClick={() => setReload(current => current + 1)}>Reload incident</button>}</p>}
    {!incident && !error && <p role="status">Loading incident…</p>}
    {incident && <>
      <p className="incident-number">{incident.number}</p>
      <h2>{incident.title}</h2>
      <p className="muted">{labels[incident.status]} · {incident.priority} · {labels[incident.category]}</p>
      <p className="incident-text">{incident.description}</p>
      {incident.resolution && <><h3>Resolution</h3><p className="incident-text">{incident.resolution}</p></>}
      {staff && <form key={incident.version} onSubmit={event => void save(event)}>
        <h3>Manage incident</h3>
        <fieldset disabled={busy || conflict}>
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
            <label>Resolution<textarea name="resolution" required maxLength={2000} /></label>}
          {status === 'IN_PROGRESS' && ['RESOLVED', 'CLOSED'].includes(incident.status) &&
            <label>Reopening reason<textarea name="reason" required maxLength={1000} /></label>}
          <button>Save changes</button>
        </fieldset>
      </form>}
      <div className="incident-activity">
        <section>
          <h3>Conversation</h3>
          <form onSubmit={comment}>
            <fieldset disabled={busy}>
              {staff && <label>Visibility<select name="visibility">
                <option value="PUBLIC">Reply to reporter</option><option value="INTERNAL">Internal note</option>
              </select></label>}
              <label>Message<textarea name="body" rows={3} maxLength={4000} required /></label>
              <button className="primary">Post message</button>
            </fieldset>
          </form>
          <ul className="incident-list">{activity.comments.map(item => <li key={item.id}>
            <small>{item.visibility === 'INTERNAL' ? 'Internal note · ' : ''}{when(item.createdAt)}</small>
            <p className="incident-text">{item.body}</p>
          </li>)}</ul>
          {activity.commentCursor && <button disabled={busy} onClick={() => more('comments')}>Older messages</button>}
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
          {activity.eventCursor && <button disabled={busy} onClick={() => more('events')}>Older activity</button>}
        </section>
      </div>
    </>}
  </section>
}
