import { useEffect, useState } from 'react'
import type { FormEvent } from 'react'
import { api, ApiError } from './lib/api'
import { apiIsHealthy } from './lib/health'
import './app.css'
import { IncidentDesk } from './incidents/IncidentDesk'
import { incidentLocation } from './incidents/model'

type User = { id: string; displayName: string; email: string }
type Workspace = { id: string; name: string; role: 'ADMIN' | 'AGENT' | 'REPORTER'; timeZone: string }

export default function App() {
  const [health, setHealth] = useState('Checking connection…')
  const [user, setUser] = useState<User | null>()
  const [workspaces, setWorkspaces] = useState<Workspace[]>([])
  const [selected, setSelected] = useState(() => incidentLocation().workspaceId ?? '')
  const [register, setRegister] = useState(false)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const active = workspaces.find(workspace => workspace.id === selected) ?? workspaces[0]

  useEffect(() => {
    const sync = () => {
      const { workspaceId } = incidentLocation()
      if (workspaceId) setSelected(workspaceId)
    }
    window.addEventListener('hashchange', sync)
    return () => window.removeEventListener('hashchange', sync)
  }, [])

  function selectWorkspace(id: string) {
    setSelected(id)
    window.location.hash = '#workspace/' + id + '/incidents'
  }

  function report(error: unknown) {
    if (error instanceof ApiError && error.status === 401) {
      setUser(null)
      setWorkspaces([])
      setSelected('')
    }
    setMessage(error instanceof Error ? error.message : 'Could not complete the request.')
  }

  useEffect(() => {
    const controller = new AbortController()
    apiIsHealthy(controller.signal)
      .then(ok => setHealth(ok ? 'Connected' : 'Unavailable'))
      .catch(() => { if (!controller.signal.aborted) setHealth('Unavailable') })
    return () => controller.abort()
  }, [])

  useEffect(() => {
    async function restore() {
      try {
        const { user } = await api<{ user: User }>('/auth/me')
        setUser(user)
        setWorkspaces((await api<{ workspaces: Workspace[] }>('/workspaces')).workspaces)
      } catch (error) {
        if (error instanceof ApiError && error.status === 401) setUser(null)
        else {
          setUser(current => current ?? null)
          report(error)
        }
      }
    }
    void restore()
  }, [])

  async function perform(action: () => Promise<void>) {
    setMessage('')
    setBusy(true)
    try {
      await action()
    } catch (error) {
      report(error)
    } finally {
      setBusy(false)
    }
  }

  function submit(event: FormEvent<HTMLFormElement>, action: (data: FormData) => Promise<void>) {
    event.preventDefault()
    const data = new FormData(event.currentTarget)
    void perform(() => action(data))
  }

  return (
    <main>
      <header>
        <div><h1>ResolveIQ</h1><p className="connection" role="status">API connection: {health}</p></div>
        {user && <button disabled={busy} onClick={() => void perform(async () => {
          await api('/auth/logout', 'POST')
          setUser(null)
          setWorkspaces([])
          setSelected('')
        })}>Sign out</button>}
      </header>

      {message && <p role="status" className="notice">{message}</p>}
      {user === undefined && <p role="status">Checking your session…</p>}
      {user === null && (
        <section className="panel sign-in">
          <h2>{register ? 'Create an account' : 'Sign in'}</h2>
          <form onSubmit={event => submit(event, async data => {
            const { user } = await api<{ user: User }>(register ? '/auth/register' : '/auth/login', 'POST', Object.fromEntries(data))
            setUser(user)
            setWorkspaces((await api<{ workspaces: Workspace[] }>('/workspaces')).workspaces)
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
              submit(event, async data => {
                const { workspace } = await api<{ workspace: Workspace }>('/workspaces', 'POST', { name: data.get('name') })
                setWorkspaces(current => [...current, workspace])
                selectWorkspace(workspace.id)
                form.reset()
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
              <form onSubmit={event => submit(event, async data => {
                const { workspace } = await api<{ workspace: Workspace }>('/workspaces/' + active.id + '/settings', 'PATCH', { timeZone: data.get('timeZone') })
                setWorkspaces(current => current.map(item => item.id === workspace.id ? workspace : item))
                setMessage('Settings saved.')
              })}>
                <fieldset disabled={busy}>
                  <label>Workspace time zone<input name="timeZone" defaultValue={active.timeZone} placeholder="Asia/Kolkata" required maxLength={80} /></label>
                  <button>Save settings</button>
                </fieldset>
              </form>
              <form onSubmit={event => {
                const form = event.currentTarget
                submit(event, async data => {
                  await api('/workspaces/' + active.id + '/members', 'POST', Object.fromEntries(data))
                  setMessage('Member added.')
                  form.reset()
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
      {user && active && <IncidentDesk key={active.id} workspace={active} onSessionExpired={report} />}
    </main>
  )
}
