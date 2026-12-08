import { useId, useState } from 'react'
import type { SessionIdentity } from '../lib/requestScope'
import { useRequestScope } from '../lib/useRequestScope'
import type { ViewLocation } from '../lib/useRequestScope'
import { labels } from './model'
import { findSimilarIncidents } from './similarIncidentSearch'
import type { SimilarSearchState } from './similarIncidentSearch'

type SearchProps = {
  path: string; back: string; route: ViewLocation; session: SessionIdentity
  onSessionExpired: (identity: SessionIdentity, error: unknown) => void
}

export function SimilarIncidents({ role, ...props }: SearchProps & { role: string }) {
  if (role !== 'AGENT' && role !== 'ADMIN') return null
  return <SimilarIncidentSearch key={props.session.generation + ':' + props.path} {...props} />
}

function SimilarIncidentSearch({ path, back, route, session, onSessionExpired }: SearchProps) {
  const requests = useRequestScope(route, session.signal)
  const [search, setSearch] = useState<{ requests: typeof requests; state: SimilarSearchState }>()
  const state = search?.requests === requests ? search.state : { kind: 'idle' } as const

  return <SimilarIncidentsView back={back} state={state} onSearch={() => {
    void findSimilarIncidents(requests, path, state => setSearch({ requests, state }),
      error => onSessionExpired(session, error))
  }} />
}

export function SimilarIncidentsView({ back, state, onSearch }: {
  back: string; state: SimilarSearchState; onSearch: () => void
}) {
  const heading = useId()
  const loading = state.kind === 'loading'
  return <section className="similar-incidents" aria-labelledby={heading}>
    <div className="incident-heading">
      <h3 id={heading}>Similar incidents</h3>
      <button type="button" disabled={loading} onClick={onSearch}>
        {loading ? 'Searching…' : state.kind === 'error' ? 'Try again' : 'Find Similar Incidents'}
      </button>
    </div>
    {loading && <p role="status" className="muted">Searching for similar incidents…</p>}
    {state.kind === 'error' && <p role="alert" className="notice">{state.message}</p>}
    {state.kind === 'results' && (state.matches.length === 0
      ? <p role="status" className="muted">No compatible cached similar incidents were found.</p>
      : <>
        <p role="status" className="muted">{state.matches.length} {state.matches.length === 1 ? 'match' : 'matches'} found.</p>
        <ol className="incident-list similar-incident-list">
          {state.matches.map(match => <li key={match.id}>
            <a href={back + '/' + encodeURIComponent(match.id)}>
              <span className="incident-number">{match.number}</span><strong>{match.title}</strong>
            </a>
            <div className="similar-incident-meta">
              <span className="incident-badge">{labels[match.status]}</span>
              <span className="incident-badge">{match.priority}</span>
              <span>{labels[match.category]}</span>
              <span className="similar-incident-score">{Math.round(match.similarity * 100)}% similarity</span>
            </div>
          </li>)}
        </ol>
      </>)}
  </section>
}
