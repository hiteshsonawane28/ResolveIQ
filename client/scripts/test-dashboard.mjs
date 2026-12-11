import assert from 'node:assert/strict'
import test from 'node:test'
import { refreshDashboard } from '../src/incidents/dashboardRequests.ts'
import { createRequestScope, createSessionState } from '../src/lib/requestScope.ts'

const summary = { activeIncidents: 4, activeP1Incidents: 2,
  incidentsByStatus: { OPEN: 4, ACKNOWLEDGED: 0, IN_PROGRESS: 0, RESOLVED: 0, CLOSED: 3 },
  activeIncidentsByPriority: { P1: 2, P2: 1, P3: 1, P4: 0 } }

function network(t) {
  const calls = []
  // Resolve even after abort to exercise the identity guard independently of fetch cancellation.
  t.mock.method(globalThis, 'fetch', (url, options) => new Promise(resolve => {
    calls.push({ url, options, reply: (status, body) => resolve(Response.json(body, { status })) })
  }))
  return calls
}

test('fetches one workspace summary per refresh and rejects duplicate requests while loading', async t => {
  const calls = network(t), states = [], scope = createRequestScope()
  const refresh = () => refreshDashboard(scope, '/workspaces/a', state => states.push(state), assert.fail)
  const pending = refresh()
  await refresh()
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, '/api/workspaces/a/analytics/summary')
  assert.equal(calls[0].options.method, 'GET')
  assert.deepEqual(states, [{ kind: 'loading' }])
  calls[0].reply(200, summary)
  await pending
  assert.deepEqual(states[1].summary, summary)
  assert.ok(states[1].refreshedAt instanceof Date)
})

test('errors and missing metrics never become zeros; denial and current session expiry are distinct', async t => {
  const calls = network(t), scope = createRequestScope()
  let state, expired
  for (const [status, body, kind] of [[503, { error: 'private' }, 'error'], [200, {}, 'error'],
    [403, {}, 'denied'], [404, {}, 'denied'], [200, summary, 'ready'], [401, { error: 'private' }, 'loading']]) {
    const pending = refreshDashboard(scope, '/workspaces/a', value => { state = value }, error => { expired = error })
    calls.at(-1).reply(status, body)
    await pending
    assert.equal(state.kind, kind)
    if (kind !== 'ready') assert.deepEqual(state, { kind })
  }
  assert.equal(expired.status, 401)
  assert.equal(expired.message, 'Sign in to continue.')
})

for (const change of ['workspace', 'session']) {
  for (const status of [200, 401]) {
    test('late ' + status + ' is ignored after ' + change + ' changes', async t => {
      const calls = network(t), sessions = createSessionState(), first = sessions.start()
      const a = createRequestScope(undefined, first.signal)
      const states = []
      const update = state => states.push(state)
      const pending = refreshDashboard(a, '/workspaces/a', update, assert.fail)
      const next = change === 'session' ? sessions.start() : first
      if (change === 'workspace') a.deactivate()
      const b = createRequestScope(undefined, next.signal)
      const fresh = refreshDashboard(b, change === 'workspace' ? '/workspaces/b' : '/workspaces/a', update, assert.fail)
      calls[1].reply(200, summary)
      await fresh
      const current = states.at(-1)
      calls[0].reply(status, status === 200 ? { ...summary, activeIncidents: 99 } : { error: 'obsolete' })
      await pending
      assert.equal(current.kind, 'ready')
      assert.equal(states.length, 3)
      assert.equal(states.at(-1), current)
      assert.equal(next.signal.aborted, false)
    })
  }
}
