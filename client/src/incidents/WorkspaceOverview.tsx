import { useCallback, useId, useState, useSyncExternalStore } from 'react'
import type { SessionIdentity } from '../lib/requestScope'
import { useRequestScope } from '../lib/useRequestScope'
import type { ViewLocation } from '../lib/useRequestScope'
import { refreshDashboard, statuses } from './dashboardRequests'
import type { DashboardState } from './dashboardRequests'
import { labels, priorities } from './model'

type Props = {
  path: string
  route: ViewLocation
  session: SessionIdentity
  onSessionExpired: (identity: SessionIdentity, error: unknown) => void
}

export function WorkspaceOverview(props: Props) {
  const { signal } = props.session
  const subscribe = useCallback((notify: () => void) => {
    signal.addEventListener('abort', notify)
    return () => signal.removeEventListener('abort', notify)
  }, [signal])
  const ended = useSyncExternalStore(subscribe, () => signal.aborted)
  return ended ? null : <ActiveWorkspaceOverview key={props.session.generation} {...props} />
}

function ActiveWorkspaceOverview({ path, route, session, onSessionExpired }: Props) {
  const id = useId()
  const requests = useRequestScope(route, session.signal)
  const [open, setOpen] = useState(false)
  const [state, setState] = useState<DashboardState>({ kind: 'loading' })
  const refresh = () => void refreshDashboard(requests, path, setState, error => onSessionExpired(session, error))
  const busy = state.kind === 'loading'
  const denied = state.kind === 'denied'
  const summary = state.kind === 'ready' ? state.summary : undefined

  function toggle() {
    if (open) requests.cancel('dashboard')
    else refresh()
    setOpen(!open)
  }

  return <section className="workspace-overview">
    <h3><button type="button" aria-expanded={open} aria-controls={id} onClick={toggle}>Workspace overview</button></h3>
    <div id={id} hidden={!open}>
      <p role="status">{busy ? 'Loading workspace overview…' : denied ? 'You do not have access to this workspace overview.'
        : state.kind === 'error' ? 'Could not load the workspace overview. Try again.'
        : state.kind === 'ready' && <>Workspace figures as of the last successful refresh:{' '}
          <time dateTime={state.refreshedAt.toISOString()}>{state.refreshedAt.toLocaleString()}</time>.</>}</p>
      <button type="button" aria-disabled={busy || denied} onClick={() => { if (!busy && !denied) refresh() }}>
        {state.kind === 'error' ? 'Retry workspace overview' : 'Refresh workspace overview'}
      </button>
      {summary && <>
        {statuses.every(status => summary.incidentsByStatus[status] === 0) && <p>No incidents in this workspace.</p>}
        <dl><dt>Active incidents</dt><dd>{summary.activeIncidents}</dd>
          <dt>Active P1 incidents</dt><dd>{summary.activeP1Incidents}</dd></dl>
        <div className="overview-tables">
          <table><caption>Incidents by status</caption>
            <thead><tr><th scope="col">Status</th><th scope="col">Count</th></tr></thead>
            <tbody>{statuses.map(status => <tr key={status}><th scope="row">{labels[status]}</th>
              <td>{summary.incidentsByStatus[status]}</td></tr>)}</tbody></table>
          <table><caption>Active incidents by priority</caption>
            <thead><tr><th scope="col">Priority</th><th scope="col">Count</th></tr></thead>
            <tbody>{priorities.map(priority => <tr key={priority}><th scope="row">{priority}</th>
              <td>{summary.activeIncidentsByPriority[priority]}</td></tr>)}</tbody></table>
        </div>
      </>}
    </div>
  </section>
}
