import { useEffect, useState } from 'react'
import type { FormEvent } from 'react'
import { api, ApiError } from '../lib/api'
import type { SessionIdentity } from '../lib/requestScope'
import { useRequestScope } from '../lib/useRequestScope'
import type { ViewLocation } from '../lib/useRequestScope'
import { categories, incidentLocation, labels, priorities, transitions } from './model'
import type { Assignee, IncidentRow } from './model'
import { IncidentDetail } from './IncidentDetail'
import { WorkspaceOverview } from './WorkspaceOverview'
import { createIncident, loadIncidentPage } from './requests'
import './incidents.css'

type Props = {
  workspace: { id: string; role: string }
  route: ViewLocation
  session: SessionIdentity
  onSessionExpired: (identity: SessionIdentity, error: unknown) => void
}

export function IncidentDesk({ workspace, route, session, onSessionExpired }: Props) {
  const path = '/workspaces/' + workspace.id
  const href = '#workspace/' + workspace.id + '/incidents'
  const staff = workspace.role !== 'REPORTER'
  const requests = useRequestScope(route, session.signal)
  const location = incidentLocation(route.hash)
  const detail = location.workspaceId === workspace.id ? location.incidentId : undefined
  const [showCreate, setShowCreate] = useState(false)
  const [assignees, setAssignees] = useState<Assignee[]>([])
  const [filters, setFilters] = useState({ status: '', priority: '', category: '', assigneeId: '' })
  const [rows, setRows] = useState<IncidentRow[]>([])
  const [cursor, setCursor] = useState<string | null>(null)
  const [revision, setRevision] = useState(0)
  const [pending, setPending] = useState(true)
  const [saving, setSaving] = useState(false)
  const [paging, setPaging] = useState(false)
  const [error, setError] = useState('')
  const query = new URLSearchParams(Object.entries(filters).filter(([, value]) => value !== '')).toString()

  function report(error: unknown) {
    if (error instanceof ApiError && error.status === 401) onSessionExpired(session, error)
    else setError(error instanceof Error ? error.message : 'Could not load incidents.')
  }

  useEffect(() => {
    setShowCreate(false)
    setSaving(false)
    setPaging(false)
  }, [requests])

  useEffect(() => {
    if (!staff) return
    void requests.run('assignees', async request => {
      const result = await api<{ assignees: Assignee[] }>(path + '/incident-assignees', 'GET', undefined, request.signal)
      request.commit(() => setAssignees(result.assignees))
    }, { error: report })
    return () => requests.cancel('assignees')
  }, [staff, path, requests])

  useEffect(() => {
    if (detail) return
    void requests.run('list', request => loadIncidentPage(request, path, query, (rows, cursor) => {
      setRows(rows)
      setCursor(cursor)
    }), {
      start() { setPending(true); setPaging(false); setError(''); setRows([]); setCursor(null) },
      error: report,
      finish: () => setPending(false),
    })
    return () => requests.cancel('list')
  }, [path, detail, query, revision, requests])

  function changeFilter(key: keyof typeof filters, value: string) {
    if (filters[key] === value) return
    requests.cancel('list')
    setPending(true)
    setFilters({ ...filters, [key]: value })
  }

  function retry() {
    requests.cancel('list')
    setPending(true)
    setRevision(value => value + 1)
  }

  function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const body = Object.fromEntries(new FormData(event.currentTarget))
    void requests.run('create', request => createIncident(request, path, body, id => {
      window.location.hash = href + '/' + id
    }), {
      start() { setSaving(true); setError('') },
      error: report,
      finish: () => setSaving(false),
    })
  }

  function more() {
    if (!cursor || pending) return
    const params = new URLSearchParams(query)
    params.set('before', cursor)
    void requests.run('list', request => loadIncidentPage(request, path, params.toString(), (rows, cursor) => {
      setRows(current => [...current, ...rows])
      setCursor(cursor)
    }), {
      start() { setPaging(true); setError('') },
      error: report,
      finish: () => setPaging(false),
    })
  }

  if (detail) {
    return <IncidentDetail key={detail} path={path + '/incidents/' + detail} back={href}
      route={route} session={session} role={workspace.role} assignees={assignees} onSessionExpired={onSessionExpired} />
  }

  return <section className="panel incident-desk">
    <div className="incident-heading">
      <h2>{staff ? 'Incident queue' : 'My incidents'}</h2>
      <button className="primary" onClick={() => { setShowCreate(current => !current); setError('') }} disabled={saving || paging}>
        {showCreate ? 'Cancel' : 'New incident'}
      </button>
    </div>
    {(workspace.role === 'ADMIN' || workspace.role === 'AGENT') &&
      <WorkspaceOverview key={route.hash} path={path} route={route} session={session} onSessionExpired={onSessionExpired} />}
    {error && <p role="alert" className="notice">{error} {!showCreate && <button onClick={retry}>Retry</button>}</p>}
    {showCreate && <form onSubmit={event => void create(event)} className="incident-create">
      <fieldset disabled={saving || paging}>
        <label>Title<input name="title" required maxLength={160} autoFocus /></label>
        <label>Description<textarea name="description" required maxLength={4000} rows={4} /></label>
        <button className="primary">Submit incident</button>
      </fieldset>
    </form>}
    <fieldset className="incident-filters" disabled={saving || paging}>
      <label>Status<select value={filters.status} onChange={e => changeFilter('status', e.target.value)}>
        <option value="">All statuses</option>
        {(Object.keys(transitions) as (keyof typeof transitions)[]).map(status => <option key={status} value={status}>{labels[status]}</option>)}
      </select></label>
      <label>Priority<select value={filters.priority} onChange={e => changeFilter('priority', e.target.value)}>
        <option value="">All priorities</option>
        {priorities.map(priority => <option key={priority}>{priority}</option>)}
      </select></label>
      <label>Category<select value={filters.category} onChange={e => changeFilter('category', e.target.value)}>
        <option value="">All categories</option>
        {categories.map(category => <option key={category} value={category}>{labels[category]}</option>)}
      </select></label>
      {staff && <label>Assignee<select value={filters.assigneeId} onChange={e => changeFilter('assigneeId', e.target.value)}>
        <option value="">All assignees</option>
        {assignees.map(person => <option key={person.id} value={person.id}>{person.displayName}</option>)}
      </select></label>}
    </fieldset>
    {pending && <p role="status">Loading incidents…</p>}
    {!pending && !error && rows.length === 0 && <p className="muted">No incidents match this view.</p>}
    {rows.length > 0 && <ul className="incident-list">
      {rows.map(incident => <li key={incident.id}>
        <a href={href + '/' + incident.id}>
          <span className="incident-number">{incident.number}</span><strong>{incident.title}</strong>
          <span className="incident-meta">{labels[incident.status]} · {incident.priority} · {labels[incident.category]}</span>
        </a>
      </li>)}
    </ul>}
    {cursor && <button disabled={saving || paging || pending} onClick={() => void more()}>Load older incidents</button>}
  </section>
}
