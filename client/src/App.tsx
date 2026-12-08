import { useEffect, useLayoutEffect, useState } from 'react'
import type { FormEvent } from 'react'
import { api, ApiError } from './lib/api'
import { apiIsHealthy } from './lib/health'
import { createSessionState } from './lib/requestScope'
import type { RequestTicket, SessionIdentity } from './lib/requestScope'
import { useRequestScope } from './lib/useRequestScope'
import type { ViewLocation } from './lib/useRequestScope'
import { IncidentDesk } from './incidents/IncidentDesk'
import { EmbeddingBackfill } from './incidents/EmbeddingBackfill'
import { incidentLocation } from './incidents/model'
import './app.css'

type User = { id: string; displayName: string; email: string }
type Workspace = { id: string; name: string; role: 'ADMIN' | 'AGENT' | 'REPORTER'; timeZone: string }

export default function App() {
  const [health, setHealth] = useState('Checking connection…')
  const [account, setAccount] = useState<{ user: User; identity: SessionIdentity } | null>()
  const [workspaces, setWorkspaces] = useState<Workspace[]>([])
  const [register, setRegister] = useState(false)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [sessions] = useState(createSessionState)
  const requests = useRequestScope()
  const [route, setRoute] = useState<ViewLocation>(() => ({ hash: window.location.hash }))
  const user = account === null ? null : account?.user
  const active = workspaces.find(workspace => workspace.id === incidentLocation(route.hash).workspaceId) ?? workspaces[0]

  useLayoutEffect(() => {
    // Capture each visit separately, including a quick back/forward to the same hash.
    const sync = () => setRoute({ hash: window.location.hash })
    window.addEventListener('hashchange', sync)
    return () => window.removeEventListener('hashchange', sync)
  }, [])

  function selectWorkspace(id: string) {
    window.location.hash = '#workspace/' + id + '/incidents'
  }

  function publishSession(user: User) {
    setAccount({ user, identity: sessions.start() })
  }

  function clearAccount() {
    setAccount(null)
    setWorkspaces([])
  }

  function report(error: unknown) {
    if (error instanceof ApiError && error.status === 401) {
      sessions.end()
      clearAccount()
    }
    setMessage(error instanceof Error ? error.message : 'Could not complete the request.')
  }

  function expireSession(identity: SessionIdentity, error: unknown) {
    if (!sessions.expire(identity)) return
    requests.cancel('restore')
    requests.cancel('action')
    setBusy(false)
    clearAccount()
    setMessage(error instanceof Error ? error.message : 'Sign in to continue.')
  }

  useEffect(() => {
    const controller = new AbortController()
    apiIsHealthy(controller.signal)
      .then(ok => { if (!controller.signal.aborted) setHealth(ok ? 'Connected' : 'Unavailable') })
      .catch(() => { if (!controller.signal.aborted) setHealth('Unavailable') })
    return () => controller.abort()
  }, [])

  async function loadWorkspaces(request: RequestTicket) {
    if (!request.isCurrent()) return
    const { workspaces } = await api<{ workspaces: Workspace[] }>('/workspaces', 'GET', undefined, request.signal)
    request.commit(() => setWorkspaces(workspaces))
  }

  useEffect(() => {
    void requests.run('restore', async request => {
      const { user } = await api<{ user: User }>('/auth/me', 'GET', undefined, request.signal)
      try {
        await loadWorkspaces(request)
      } catch (error) {
        request.commit(() => publishSession(user))
        throw error
      }
      request.commit(() => publishSession(user))
    }, {
      error(error) {
        if (error instanceof ApiError && error.status === 401) {
          sessions.end()
          clearAccount()
        } else {
          setAccount(current => current ?? null)
          report(error)
        }
      },
    })
    return () => requests.cancel('restore')
  }, [requests])

  function perform(action: (request: RequestTicket) => Promise<void>) {
    return requests.run('action', action, {
      start() { setMessage(''); setBusy(true) },
      error: report,
      finish: () => setBusy(false),
    })
  }

  function submit(event: FormEvent<HTMLFormElement>, action: (data: FormData, request: RequestTicket) => Promise<void>) {
    event.preventDefault()
    const data = new FormData(event.currentTarget)
    void perform(request => action(data, request))
  }

  return (
    <main>
      <header>
        <div><h1>ResolveIQ</h1><p className="connection" role="status">API connection: {health}</p></div>
        {user && <button disabled={busy} onClick={() => void perform(async request => {
          requests.cancel('restore')
          sessions.end()
          try {
            await api('/auth/logout', 'POST', undefined, request.signal)
            request.commit(clearAccount)
          } catch (error) {
            request.commit(() => publishSession(user))
            throw error
          }
        })}>Sign out</button>}
      </header>

      {message && <p role="status" className="notice">{message}</p>}
      {user === undefined && <p role="status">Checking your session…</p>}
      {user === null && (
        <section className="panel sign-in">
          <h2>{register ? 'Create an account' : 'Sign in'}</h2>
          <form onSubmit={event => submit(event, async (data, request) => {
            const { user } = await api<{ user: User }>(register ? '/auth/register' : '/auth/login', 'POST', Object.fromEntries(data), request.signal)
            request.commit(() => publishSession(user))
            await loadWorkspaces(request)
          })}>
            <fieldset disabled={busy}>
              {register && <label>Name<input name="displayName" autoComplete="name" required maxLength={80} /></label>}
              <label>Email<input name="email" type="email" autoComplete="email" required maxLength={254} /></label>
              <label>Password<input name="password" type="password" required minLength={register ? 12 : undefined}
                autoComplete={register ? 'new-password' : 'current-password'} /></label>
              <button className="primary">{register ? 'Create account' : 'Sign in'}</button>
            </fieldset>
          </form>
          <button className="link" disabled={busy} onClick={() => {
            setRegister(!register)
            setMessage('')
          }}>{register ? 'Already have an account? Sign in' : 'Create an account'}</button>
        </section>
      )}
      {user && (
        <div className="workspace-layout">
          <section className="panel">
            <h2>Your workspaces</h2>
            <p className="muted">{user.displayName} · {user.email}</p>
            {active && <label>Workspace
              <select value={active.id} onChange={event => selectWorkspace(event.target.value)} disabled={busy}>
                {workspaces.map(workspace => <option key={workspace.id} value={workspace.id}>{workspace.name}</option>)}
              </select>
            </label>}
            <form onSubmit={event => {
              const form = event.currentTarget
              submit(event, async (data, request) => {
                const { workspace } = await api<{ workspace: Workspace }>('/workspaces', 'POST', { name: data.get('name') }, request.signal)
                request.commit(() => {
                  setWorkspaces(current => [...current, workspace])
                  selectWorkspace(workspace.id)
                  form.reset()
                })
              })
            }}>
              <fieldset disabled={busy}>
                <label>New workspace name<input name="name" required maxLength={80} /></label>
                <button className="primary">Create workspace</button>
              </fieldset>
            </form>
          </section>
          {active && <section className="panel" key={active.id}>
            <h2>{active.name}</h2>
            <dl><dt>Your role</dt><dd>{active.role.toLowerCase()}</dd><dt>Time zone</dt><dd>{active.timeZone}</dd></dl>
            {active.role === 'ADMIN' && <>
              <form onSubmit={event => submit(event, async (data, request) => {
                const { workspace } = await api<{ workspace: Workspace }>('/workspaces/' + active.id + '/settings', 'PATCH', { timeZone: data.get('timeZone') }, request.signal)
                request.commit(() => {
                  setWorkspaces(current => current.map(item => item.id === workspace.id ? workspace : item))
                  setMessage('Settings saved.')
                })
              })}>
                <fieldset disabled={busy}>
                  <label>Workspace time zone<input name="timeZone" defaultValue={active.timeZone} placeholder="Asia/Kolkata" required maxLength={80} /></label>
                  <button>Save settings</button>
                </fieldset>
              </form>
              <form onSubmit={event => {
                const form = event.currentTarget
                submit(event, async (data, request) => {
                  await api('/workspaces/' + active.id + '/members', 'POST', Object.fromEntries(data), request.signal)
                  request.commit(() => {
                    setMessage('Member added.')
                    form.reset()
                  })
                })
              }}>
                <fieldset disabled={busy}>
                  <label>Registered member’s email<input name="email" type="email" required maxLength={254} /></label>
                  <label>Role<select name="role"><option value="REPORTER">Reporter</option><option value="AGENT">Agent</option></select></label>
                  <button>Add member</button>
                </fieldset>
              </form>
            </>}
          </section>}
        </div>
      )}
      {account && active && <EmbeddingBackfill workspaceId={active.id} role={active.role}
        route={route} session={account.identity} onSessionExpired={expireSession} />}
      {account && active && <IncidentDesk key={account.identity.generation + ':' + active.id} workspace={active}
        route={route} session={account.identity} onSessionExpired={expireSession} />}
    </main>
  )
}
