import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createApp } from '../src/app.ts'
import { setContext } from '../src/db/context.ts'
import { withWorkspace } from '../src/db/workspace.ts'
import { connectIsolatedFixtureDatabases } from './isolated-db.mjs'

const { db, owner } = await connectIsolatedFixtureDatabases()
const incidentQueries = []
const observedDb = db.$extends({ query: { incident: {
  $allOperations({ operation, args, query }) {
    incidentQueries.push({ operation, args })
    return query(args)
  },
} } })
const server = createApp(observedDb, randomBytes(32).toString('hex'), false).listen(0, '127.0.0.1')
const users = []
const workspaces = []
const password = randomBytes(18).toString('hex')

try {
  await once(server, 'listening')
  const base = `http://127.0.0.1:${server.address().port}/api`

  async function call(status, path, actor, method = 'GET', body) {
    const headers = method === 'GET' ? {} : { 'Content-Type': 'application/json', 'X-ResolveIQ-Request': '1' }
    if (actor) headers.Cookie = actor.cookie
    const response = await fetch(base + path, { method, headers, body: JSON.stringify(body) })
    assert.equal(response.status, status, method + ' ' + path)
    return response
  }
  async function register(displayName) {
    const email = `dashboard-${randomUUID()}@example.test`
    const res = await call(201, '/auth/register', null, 'POST', { email, displayName, password })
    const { user } = await res.json()
    users.push(user.id)
    return { ...user, cookie: res.headers.get('set-cookie').split(';')[0] }
  }
  async function workspace(actor) {
    const res = await call(201, '/workspaces', actor, 'POST', { name: 'Synthetic dashboard workspace' })
    const { workspace } = await res.json()
    workspaces.push(workspace.id)
    return workspace.id
  }
  async function summary(status, id, actor) {
    incidentQueries.length = 0
    const res = await call(status, '/workspaces/' + id + '/analytics/summary', actor)
    assert.equal(res.headers.get('cache-control'), 'no-store')
    assert.deepEqual(incidentQueries, status === 200 ? [{
      operation: 'groupBy', args: { by: ['status', 'priority'], where: { organizationId: id }, _count: { _all: true } },
    }] : [])
    return res.json()
  }
  async function incident(workspaceId, reporter) {
    const res = await call(201, '/workspaces/' + workspaceId + '/incidents', reporter, 'POST',
      { title: 'Synthetic dashboard ticket', description: 'Synthetic text excluded from metrics.' })
    return (await res.json()).incident
  }

  const admin = await register('Dashboard Admin')
  const agent = await register('Dashboard Agent')
  const reporter = await register('Dashboard Reporter')
  const a = await workspace(admin)
  const b = await workspace(admin)
  const home = '/workspaces/' + a
  for (const [actor, role] of [[agent, 'AGENT'], [reporter, 'REPORTER']]) {
    await call(201, home + '/members', admin, 'POST', { email: actor.email, role })
  }

  const emptyDenial = await summary(404, b, agent)
  assert.deepEqual(await summary(200, a, agent), {
    activeIncidents: 0, activeP1Incidents: 0,
    incidentsByStatus: { OPEN: 0, ACKNOWLEDGED: 0, IN_PROGRESS: 0, RESOLVED: 0, CLOSED: 0 },
    activeIncidentsByPriority: { P1: 0, P2: 0, P3: 0, P4: 0 },
  })
  const own = await incident(a, reporter)
  const ownPath = home + '/incidents/' + own.id
  await call(200, ownPath, reporter)
  await call(201, ownPath + '/comments', agent, 'POST', { visibility: 'INTERNAL', body: 'Synthetic private note' })
  for (const finalStatus of ['IN_PROGRESS', 'RESOLVED', 'CLOSED']) {
    let row = await incident(a, reporter)
    for (const status of ['ACKNOWLEDGED', 'IN_PROGRESS', 'RESOLVED', 'CLOSED']) {
      const res = await call(200, home + '/incidents/' + row.id, agent, 'PATCH', {
        version: row.version, status, priority: 'P1', ...(status === 'RESOLVED' && { resolution: 'Synthetic resolution' }),
      })
      row = (await res.json()).incident
      if (status === finalStatus) break
    }
  }
  await incident(b, admin)
  const expected = {
    activeIncidents: 2, activeP1Incidents: 1,
    incidentsByStatus: { OPEN: 1, ACKNOWLEDGED: 0, IN_PROGRESS: 1, RESOLVED: 1, CLOSED: 1 },
    activeIncidentsByPriority: { P1: 1, P2: 0, P3: 1, P4: 0 },
  }
  for (const actor of [admin, agent]) assert.deepEqual(await summary(200, a, actor), expected)
  console.log('PASS: empty and populated metrics, exact private-data-free response, one scoped groupBy per staff GET.')

  await summary(401, a, null)
  await summary(403, a, reporter)
  assert.deepEqual(await summary(404, b, agent), emptyDenial)
  assert.deepEqual(await summary(404, 'invalid-id', admin), emptyDenial)
  await call(204, '/auth/logout', agent, 'POST')
  await summary(401, a, agent)
  await owner.$transaction(async tx => {
    await setContext(tx, 'resolveiq.user_id', admin.id)
    const expired = await tx.session.updateMany({ where: { userId: admin.id }, data: { expiresAt: new Date(0) } })
    assert.equal(expired.count, 1)
  })
  await summary(401, a, admin)
  console.log('PASS: Reporter, nonmember, malformed workspace ID, anonymous, revoked and expired sessions denied before aggregation.')
} finally {
  try {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    for (const id of workspaces) {
      await withWorkspace(owner, id, async tx => {
        await tx.organization.delete({ where: { id } })
        assert.equal(await tx.organization.count({ where: { id } }), 0)
      })
    }
    for (const id of users) {
      await owner.$transaction(async tx => {
        await setContext(tx, 'resolveiq.user_id', id)
        await tx.user.delete({ where: { id } })
        assert.equal(await tx.user.count({ where: { id } }), 0)
        assert.equal(await tx.session.count({ where: { userId: id } }), 0)
      })
    }
    console.log(`PASS: cleaned ${workspaces.length} synthetic workspaces and ${users.length} users; no fixture sessions remain.`)
  } finally {
    await Promise.all([db.$disconnect(), owner.$disconnect()])
  }
}
