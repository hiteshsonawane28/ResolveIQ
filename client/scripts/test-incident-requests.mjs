import assert from 'node:assert/strict'
import test from 'node:test'
import { createRequestScope, createSessionState } from '../src/lib/requestScope.ts'
import {
  createIncident, loadIncident, loadIncidentPage, postIncidentComment, saveIncident,
} from '../src/incidents/requests.ts'

const workspaceA = '/workspaces/workspace-a'
const workspaceB = '/workspaces/workspace-b'
const incidentA = workspaceA + '/incidents/incident-a'
const incidentB = workspaceA + '/incidents/incident-b'

function network(t) {
  const pending = []
  t.mock.method(globalThis, 'fetch', (path, options) => new Promise(resolve => {
    // A transport that ignores cancellation still delivers its response.
    pending.push({ path, options, respond: (body, status = 200) => resolve(Response.json(body, { status })) })
  }))
  return pending
}

test('a delayed workspace A list cannot overwrite workspace B', async t => {
  const pending = network(t)
  let workspace = workspaceA
  const a = createRequestScope(() => workspace === workspaceA)
  const b = createRequestScope(() => workspace === workspaceB)
  let rows
  const update = result => { rows = result }
  const first = a.run('list', request => loadIncidentPage(request, workspaceA, '', update))
  workspace = workspaceB
  const second = b.run('list', request => loadIncidentPage(request, workspaceB, '', update))
  pending[1].respond({ incidents: [{ id: 'B' }], nextCursor: null })
  await second
  pending[0].respond({ incidents: [{ id: 'private A' }], nextCursor: null })
  await first
  assert.deepEqual(rows, [{ id: 'B' }])
})

test('an obsolete 401 cannot expire a newer session, and a current 401 does', async t => {
  const pending = network(t)
  const sessions = createSessionState()
  const old = sessions.start()
  const oldRequests = createRequestScope(() => true, old.signal)
  let handlerCalls = 0
  let signedOut = false
  const on401 = identity => error => {
    assert.equal(error.status, 401)
    handlerCalls++
    if (sessions.expire(identity)) signedOut = true
  }
  const first = oldRequests.run('list', request => loadIncidentPage(request, workspaceA, '', assert.fail), { error: on401(old) })
  const current = sessions.start()
  assert.equal(pending[0].options.signal.aborted, true)
  pending[0].respond({ error: 'Old session' }, 401)
  await first
  assert.equal(handlerCalls, 0)
  on401(old)({ status: 401 }) // Exercise the session handler's independent identity check.
  assert.equal(signedOut, false)
  assert.equal(current.signal.aborted, false)

  const currentRequests = createRequestScope(() => true, current.signal)
  const second = currentRequests.run('list', request => loadIncidentPage(request, workspaceB, '', assert.fail), { error: on401(current) })
  pending[1].respond({ error: 'Current session expired' }, 401)
  await second
  assert.equal(handlerCalls, 2)
  assert.equal(signedOut, true)
  assert.equal(current.signal.aborted, true)
})

test('leaving the create view prevents late navigation and duplicate submission', async t => {
  const pending = network(t)
  let route = 'list'
  let navigation
  const scope = createRequestScope(() => route === 'list')
  const submit = () => scope.run('create', request =>
    createIncident(request, workspaceA, { title: 'New incident' }, id => { navigation = id }), { finish: () => { navigation = 'old completion' } })
  const first = submit()
  await submit()
  assert.equal(pending.length, 1)
  assert.equal(pending[0].options.method, 'POST')
  route = 'other view'
  scope.deactivate()
  assert.equal(pending[0].options.signal.aborted, true)
  pending[0].respond({ incident: { id: 'old incident' } }, 201)
  await first
  assert.equal(navigation, undefined)
})

test('late save and comment responses cannot update a different incident view', async t => {
  const pending = network(t)
  let viewed = incidentA
  const old = createRequestScope(() => viewed === incidentA)
  const effects = []
  const save = old.run('save', request => saveIncident(request, incidentA, { version: 1 },
    () => effects.push('saved'), () => effects.push('conflict')))
  const comment = old.run('comment', request => postIncidentComment(request, incidentA, { body: 'Old view' },
    () => effects.push('reset')))
  viewed = incidentB
  old.deactivate()
  assert.ok(pending.every(call => call.options.signal.aborted))
  pending[1].respond({ comment: { body: 'Old view' } }, 201)
  pending[0].respond({ incident: { id: 'incident-a', version: 2 } })
  await Promise.all([save, comment])
  assert.deepEqual(effects, [])
})

test('a cancelled page cannot append rows or change a newer cursor out of order', async t => {
  const pending = network(t)
  const scope = createRequestScope()
  let rows = []
  let cursor
  let finished = 0
  const load = query => scope.run('list', request => loadIncidentPage(request, workspaceA, query, (pageRows, next) => {
    rows = [...rows, ...pageRows]
    cursor = next
  }), { finish: () => { finished++ } })
  const old = load('before=25')
  scope.cancel('list') // A filter change invalidates the old page before starting the new list.
  const fresh = load('status=OPEN')
  pending[1].respond({ incidents: [{ id: 'new filter' }], nextCursor: '100' })
  await fresh
  pending[0].respond({ incidents: [{ id: 'stale page' }], nextCursor: '10' })
  await old
  assert.deepEqual(rows, [{ id: 'new filter' }])
  assert.equal(cursor, '100')
  assert.equal(finished, 1)
})

test('a current 409 keeps the draft, and reload applies the current incident version and activity', async t => {
  const pending = network(t)
  const scope = createRequestScope()
  let conflict = false
  let draft = 'My unsaved title'
  let version = 1
  let errors = 0
  const failed = scope.run('detail', request =>
    saveIncident(request, incidentA, { title: draft, version }, assert.fail, () => { conflict = true }), {
    error(error) { assert.equal(error.status, 409); errors++ },
  })
  pending[0].respond({ error: 'This incident changed.' }, 409)
  await failed
  assert.equal(conflict, true)
  assert.equal(draft, 'My unsaved title')
  assert.equal(errors, 1)

  const reload = scope.run('detail', request => loadIncident(request, incidentA, (incident, activity) => {
    draft = incident.title
    version = incident.version
    assert.deepEqual(activity.events, [{ id: 'new event' }])
    conflict = false
  }), { error: assert.fail })
  assert.deepEqual(pending.slice(1).map(call => call.path), [
    '/api' + incidentA, '/api' + incidentA + '/comments', '/api' + incidentA + '/events',
  ])
  pending[3].respond({ events: [{ id: 'new event' }], nextCursor: null })
  pending[2].respond({ comments: [], nextCursor: null })
  pending[1].respond({ incident: { title: 'Server title', version: 2 } })
  await reload
  assert.equal(draft, 'Server title')
  assert.equal(version, 2)
  assert.equal(conflict, false)
})

test('an obsolete 409 does not put the current incident into conflict recovery', async t => {
  const pending = network(t)
  const scope = createRequestScope()
  const effects = []
  const old = scope.run('detail', request =>
    saveIncident(request, incidentA, { version: 1 }, () => effects.push('saved'), () => effects.push('conflict')),
    { error: () => effects.push('error') })
  scope.deactivate()
  pending[0].respond({ error: 'Old conflict' }, 409)
  await old
  assert.deepEqual(effects, [])
})

test('returning to the same incident does not revive an invalidated request', async t => {
  const pending = network(t)
  const previousVisit = createRequestScope()
  const currentVisit = createRequestScope()
  let visible
  const first = previousVisit.run('detail', request => loadIncidentPage(
    request, workspaceA, '', result => { visible = result },
  ))
  previousVisit.cancelAll()
  const second = currentVisit.run('detail', request => loadIncidentPage(
    request, workspaceA, '', result => { visible = result },
  ))
  pending[1].respond({ incidents: [{ id: 'current visit' }], nextCursor: null })
  await second
  pending[0].respond({ incidents: [{ id: 'previous visit' }], nextCursor: null })
  await first
  assert.deepEqual(visible, [{ id: 'current visit' }])
})
