import { useEffect, useState } from 'react'
import type { FormEvent } from 'react'
import { api, ApiError } from '../lib/api'
import { categories, incidentLocation, labels, priorities, transitions } from './model'
import type { Assignee, IncidentRow } from './model'
import { IncidentDetail } from './IncidentDetail'
import './incidents.css'

type Props = {
  workspace: { id: string; role: string }
  onSessionExpired: (error: unknown) => void
}

export function IncidentDesk({ workspace, onSessionExpired }: Props) {
  const path = '/workspaces/' + workspace.id
  const href = '#workspace/' + workspace.id + '/incidents'
  const staff = workspace.role !== 'REPORTER'
  const [detail, setDetail] = useState(() => {
    const location = incidentLocation()
    return location.workspaceId === workspace.id ? location.incidentId : undefined
  })
  const [showCreate, setShowCreate] = useState(false)
  const [assignees, setAssignees] = useState<Assignee[]>([])
  const [filters, setFilters] = useState({ status: '', priority: '', category: '', assigneeId: '' })
  const [rows, setRows] = useState<IncidentRow[]>([])
  const [cursor, setCursor] = useState<string | null>(null)
  const [revision, setRevision] = useState(0)
  const [pending, setPending] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const query = new URLSearchParams(Object.entries(filters).filter(([, value]) => value !== '')).toString()

  function report(error: unknown) {
    if (error instanceof ApiError && error.status === 401) onSessionExpired(error)
    else setError(error instanceof Error ? error.message : 'Could not load incidents.')
  }

  useEffect(() => {
    const sync = () => {
      const location = incidentLocation()
      setDetail(location.workspaceId === workspace.id ? location.incidentId : undefined)
      setShowCreate(false)
    }
    window.addEventListener('hashchange', sync)
    return () => window.removeEventListener('hashchange', sync)
  }, [workspace.id])

  useEffect(() => {
    if (!staff) return
    let mounted = true
    api<{ assignees: Assignee[] }>(path + '/incident-assignees')
      .then(result => { if (mounted) setAssignees(result.assignees) })
      .catch(error => { if (mounted) report(error) })
    return () => { mounted = false }
  }, [staff, path])

  useEffect(() => {
    if (detail) return
    let mounted = true
    setPending(true)
    setError('')
    setRows([])
    setCursor(null)
    api<{ incidents: IncidentRow[]; nextCursor: string | null }>(path + '/incidents?' + query)
      .then(result => {
        if (!mounted) return
        setRows(result.incidents)
        setCursor(result.nextCursor)
      })
      .catch(error => { if (mounted) report(error) })
      .finally(() => { if (mounted) setPending(false) })
    return () => { mounted = false }
  }, [path, detail, query, revision])

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setSaving(true)
    setError('')
    try {
      const body = Object.fromEntries(new FormData(event.currentTarget))
      const { incident } = await api<{ incident: IncidentRow }>(path + '/incidents', 'POST', body)
      const currentWorkspace = incidentLocation().workspaceId
      if (currentWorkspace && currentWorkspace !== workspace.id) return
      setShowCreate(false)
      setDetail(incident.id)
      window.location.hash = href + '/' + incident.id
    } catch (error) {
      report(error)
    } finally {
      setSaving(false)
    }
  }

  async function more() {
    if (!cursor) return
    setSaving(true)
    setError('')
    try {
      const params = new URLSearchParams(query)
      params.set('before', cursor)
      const result = await api<{ incidents: IncidentRow[]; nextCursor: string | null }>(path + '/incidents?' + params)
      setRows(current => [...current, ...result.incidents])
      setCursor(result.nextCursor)
    } catch (error) {
      report(error)
    } finally {
      setSaving(false)
    }
  }

  if (detail) {
    return <IncidentDetail key={detail} path={path + '/incidents/' + detail} back={href}
      staff={staff} assignees={assignees} onSessionExpired={onSessionExpired} />
  }

  return <section className="panel incident-desk">
    <div className="incident-heading">
      <h2>{staff ? 'Incident queue' : 'My incidents'}</h2>
      <button className="primary" onClick={() => { setShowCreate(current => !current); setError('') }} disabled={saving}>
        {showCreate ? 'Cancel' : 'New incident'}
      </button>
    </div>
    {error && <p role="alert" className="notice">{error} {!showCreate && <button onClick={() => setRevision(x => x + 1)}>Retry</button>}</p>}
    {showCreate && <form onSubmit={event => void create(event)} className="incident-create">
      <fieldset disabled={saving}>
        <label>Title<input name="title" required maxLength={160} autoFocus /></label>
        <label>Description<textarea name="description" required maxLength={4000} rows={4} /></label>
        <button className="primary">Submit incident</button>
      </fieldset>
    </form>}
    <fieldset className="incident-filters" disabled={saving}>
      <label>Status<select value={filters.status} onChange={e => setFilters({ ...filters, status: e.target.value })}>
        <option value="">All statuses</option>
        {(Object.keys(transitions) as (keyof typeof transitions)[]).map(status => <option key={status} value={status}>{labels[status]}</option>)}
      </select></label>
      <label>Priority<select value={filters.priority} onChange={e => setFilters({ ...filters, priority: e.target.value })}>
        <option value="">All priorities</option>
        {priorities.map(priority => <option key={priority}>{priority}</option>)}
      </select></label>
      <label>Category<select value={filters.category} onChange={e => setFilters({ ...filters, category: e.target.value })}>
        <option value="">All categories</option>
        {categories.map(category => <option key={category} value={category}>{labels[category]}</option>)}
      </select></label>
      {staff && <label>Assignee<select value={filters.assigneeId} onChange={e => setFilters({ ...filters, assigneeId: e.target.value })}>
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
    {cursor && <button disabled={saving} onClick={() => void more()}>Load older incidents</button>}
  </section>
}
