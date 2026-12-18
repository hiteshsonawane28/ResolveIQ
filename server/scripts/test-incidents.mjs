import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createApp } from '../src/app.ts'
import { setContext } from '../src/db/context.ts'
import { withWorkspace } from '../src/db/workspace.ts'
import { createIncident } from '../src/incidents/service.ts'
import { connectIsolatedFixtureDatabases } from './isolated-db.mjs'

const { db, owner } = await connectIsolatedFixtureDatabases(6)
const server = createApp(db, randomBytes(32).toString('hex'), false).listen(0, '127.0.0.1')
const users = []
const workspaces = []
const password = randomBytes(18).toString('hex')

try {
  await once(server, 'listening')
  const base = `http://127.0.0.1:${server.address().port}/api`

  async function request(path, user, method = 'GET', payload) {
    const headers = { 'Content-Type': 'application/json', 'X-ResolveIQ-Request': '1' }
    if (user) headers.Cookie = user.cookie
    const response = await fetch(base + path, { method, headers, body: payload && JSON.stringify(payload) })
    const data = response.headers.get('content-type')?.includes('application/json') ? await response.json() : undefined
    return { status: response.status, data, cookie: response.headers.get('set-cookie')?.split(';')[0] }
  }

  async function expect(status, path, user, method, payload) {
    const result = await request(path, user, method, payload)
    assert.equal(result.status, status, `${method ?? 'GET'} ${path}: ${JSON.stringify(result.data)}`)
    return result
  }

  async function register(displayName) {
    const email = `incident-test-${randomUUID()}@example.test`
    const result = await expect(201, '/auth/register', null, 'POST', { displayName, email, password })
    users.push(result.data.user.id)
    return { ...result.data.user, cookie: result.cookie }
  }

  async function workspace(user, name) {
    const { data } = await expect(201, '/workspaces', user, 'POST', { name })
    workspaces.push(data.workspace.id)
    return '/workspaces/' + data.workspace.id
  }

  async function incident(prefix, user, title) {
    return (await expect(201, prefix, user, 'POST', { title, description: 'Integration fixture' })).data.incident
  }

  async function scoped(user, org, work) {
    return db.$transaction(async tx => {
      await setContext(tx, 'resolveiq.user_id', user.id)
      await setContext(tx, 'resolveiq.workspace_id', org)
      return work(tx)
    })
  }

  const admin = await register('Incident admin')
  const agent = await register('Incident agent')
  const reporter = await register('Incident reporter')
  const other = await register('Second incident reporter')
  const foreign = await register('Other workspace admin')
  const a = await workspace(admin, 'Incident test A')
  const b = await workspace(foreign, 'Incident test B')
  const aIncidents = a + '/incidents'
  const bIncidents = b + '/incidents'
  for (const [user, role] of [[agent, 'AGENT'], [reporter, 'REPORTER'], [other, 'REPORTER']]) {
    await expect(201, a + '/members', admin, 'POST', { email: user.email, role })
  }

  await expect(401, aIncidents)
  await expect(400, aIncidents, reporter, 'POST', { title: 'Invalid', description: 'Invalid', organizationId: workspaces[1] })
  await expect(400, aIncidents, reporter, 'POST', { title: '', description: 'Invalid' })
  async function login(user) {
    const result = await expect(200, '/auth/login', null, 'POST', { email: user.email, password })
    assert.equal(result.data.user.id, user.id)
    user.cookie = result.cookie
  }
  // Inject a slow statement inside the production readiness transaction.
  let cancellation
  let delayNext = true
  const probeDb = {
    $transaction: (work, options) => db.$transaction(tx => work({
      $executeRaw: tx.$executeRaw.bind(tx),
      async $queryRaw(...args) {
        if (delayNext) {
          delayNext = false
          try {
            await tx.$queryRaw`SELECT 1 FROM pg_sleep(5)`
          } catch (error) {
            cancellation = error.meta?.code
            throw error
          }
        }
        return tx.$queryRaw(...args)
      },
    }), options),
  }
  const probeServer = createApp(probeDb, randomBytes(32).toString('hex'), false).listen(0, '127.0.0.1')
  try {
    await once(probeServer, 'listening')
    const url = 'http://127.0.0.1:' + probeServer.address().port + '/api/ready'
    assert.equal((await fetch(url)).status, 503)
    assert.equal(cancellation, '57014')
    assert.equal((await fetch(url)).status, 200)
    console.log('PASS: PostgreSQL cancelled the slow readiness statement and the next probe recovered.')
  } finally {
    await new Promise(resolve => probeServer.close(resolve))
  }
  await expect(200, '/ready')
  await login(reporter)
  const own = await incident(aIncidents, reporter, 'VPN unavailable')
  const second = await incident(aIncidents, other, 'Laptop rebooting')
  const foreignIncident = await incident(bIncidents, foreign, 'Separate workspace')
  assert.deepEqual([own.number, second.number, foreignIncident.number], ['INC-0001', 'INC-0002', 'INC-0001'])
  assert.deepEqual([own.status, own.priority, own.category, own.reporterId, own.version],
    ['OPEN', 'P3', 'OTHER', reporter.id, 1])
  assert.ok(!Object.hasOwn(own, 'assigneeId'))
  const ownPath = aIncidents + '/' + own.id
  const otherPath = aIncidents + '/' + second.id
  assert.deepEqual((await expect(200, aIncidents, reporter)).data.incidents.map(row => row.id), [own.id])
  await login(agent)
  const agentList = (await expect(200, aIncidents, agent)).data.incidents
  assert.equal(agentList.length, 2)
  assert.ok(agentList.some(row => row.id === own.id))
  for (const suffix of ['', '/comments', '/events']) {
    await expect(404, otherPath + suffix, reporter)
    await expect(404, ownPath + suffix, foreign)
    await expect(404, aIncidents + '/' + foreignIncident.id + suffix, admin)
  }
  await expect(404, bIncidents, agent)
  await expect(404, ownPath, foreign, 'PATCH', { version: 1, status: 'ACKNOWLEDGED' })
  await expect(404, ownPath + '/comments', foreign, 'POST', { body: 'Cross-workspace reply' })
  const unchanged = (await expect(200, ownPath, reporter)).data.incident
  assert.equal(unchanged.status, 'OPEN')
  assert.equal(unchanged.version, 1)
  assert.deepEqual((await expect(200, ownPath + '/comments', reporter)).data.comments, [])
  assert.deepEqual((await expect(200, ownPath + '/events', reporter)).data.events.map(event => event.type), ['CREATED'])
  const unassigned = aIncidents + '?queue=unassigned-active'
  const mine = aIncidents + '?queue=my-active'
  const ids = async (path, actor) => (await expect(200, path, actor)).data.incidents.map(row => row.id)
  await owner.$transaction(async tx => {
    await setContext(tx, 'resolveiq.workspace_id', workspaces[1])
    await tx.membership.createMany({ data: { organizationId: workspaces[1], userId: other.id, role: 'AGENT', active: false } })
  })
  for (const queue of ['unassigned-active', 'my-active']) {
    const suffix = '?queue=' + queue
    await expect(401, aIncidents + suffix)
    await expect(403, aIncidents + suffix, reporter)
    await expect(404, bIncidents + suffix, agent)
    await expect(404, bIncidents + suffix, other)
  }
  await expect(201, b + '/members', foreign, 'POST', { email: agent.email, role: 'AGENT' })
  assert.deepEqual(await ids(unassigned, agent), [second.id, own.id])
  assert.deepEqual(await ids(unassigned, admin), [second.id, own.id])
  assert.deepEqual(await ids(bIncidents + '?queue=unassigned-active', agent), [foreignIncident.id])
  await expect(200, bIncidents + '/' + foreignIncident.id, agent, 'PATCH', { version: 1, assigneeId: agent.id })
  assert.deepEqual(await ids(bIncidents + '?queue=my-active', agent), [foreignIncident.id])
  for (const query of ['queue=', 'queue=unknown', 'queue=my-active&queue=unassigned-active',
    'queue=my-active&status=OPEN', 'queue=unassigned-active&assigneeId=' + agent.id]) {
    await expect(400, aIncidents + '?' + query, agent)
  }
  await expect(404, ownPath, foreign, 'PATCH', { version: 1, priority: 'P1' })
  await expect(403, ownPath, reporter, 'PATCH', { version: 1, priority: 'P1' })
  await expect(403, a + '/incident-assignees', reporter)
  assert.deepEqual((await expect(200, a + '/incident-assignees', agent)).data.assignees.map(p => p.id).sort(),
    [admin.id, agent.id].sort())
  await expect(400, ownPath, agent, 'PATCH', { version: 1, assigneeId: foreign.id })
  await expect(400, ownPath, agent, 'PATCH', { version: 1, assigneeId: reporter.id })
  await expect(409, ownPath, agent, 'PATCH', { version: 1, status: 'CLOSED' })
  await expect(400, ownPath, agent, 'PATCH', { version: 1, category: 'UNKNOWN' })

  const assigned = (await expect(200, ownPath, agent, 'PATCH', {
    version: 1, assigneeId: agent.id, priority: 'P2', category: 'NETWORK', status: 'ACKNOWLEDGED',
  })).data.incident
  assert.equal(assigned.assigneeId, agent.id)
  assert.equal(assigned.version, 2)
  assert.deepEqual(await ids(unassigned, agent), [second.id])
  assert.deepEqual(await ids(mine + '&priority=P2&category=NETWORK', agent), [own.id])
  assert.deepEqual(await ids(mine + '&priority=P2&category=OTHER', agent), [])
  assert.deepEqual(await ids(mine + '&priority=P1&category=NETWORK', agent), [])
  assert.deepEqual(await ids(mine + '&userId=' + agent.id, admin), [])
  assert.deepEqual((await expect(200, aIncidents + '?status=ACKNOWLEDGED&priority=P2&category=NETWORK&assigneeId=' + agent.id, agent))
    .data.incidents.map(row => row.id), [own.id])

  await expect(201, ownPath + '/comments', reporter, 'POST', { body: 'Public reply' })
  await expect(403, ownPath + '/comments', reporter, 'POST', { body: 'Invalid note', visibility: 'INTERNAL' })
  await expect(404, otherPath + '/comments', reporter, 'POST', { body: 'Wrong incident' })
  const note = (await expect(201, ownPath + '/comments', agent, 'POST', {
    body: 'Staff only diagnostic', visibility: 'INTERNAL',
  })).data.comment
  const publicComments = (await expect(200, ownPath + '/comments', reporter)).data
  assert.deepEqual(publicComments.comments.map(item => item.body), ['Public reply'])
  assert.equal(publicComments.nextCursor, null)
  await expect(400, ownPath + '/comments?before=' + note.id, reporter)
  const publicEvents = (await expect(200, ownPath + '/events', reporter)).data
  assert.deepEqual(publicEvents.events.map(event => event.type).sort(), ['COMMENT_ADDED', 'CREATED', 'STATUS_CHANGED'])
  assert.ok(!JSON.stringify(publicEvents).includes('Staff only diagnostic'))
  const staffEvents = (await expect(200, ownPath + '/events', admin)).data.events
  assert.ok(staffEvents.some(event => event.type === 'INTERNAL_NOTE_ADDED'))
  assert.ok(staffEvents.some(event => event.type === 'ASSIGNMENT_CHANGED'))
  await expect(200, ownPath + '/comments', agent)

  const roles = await db.$queryRaw`SELECT current_user AS name, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`
  assert.deepEqual(roles, [{ name: 'resolveiq_app', rolsuper: false, rolbypassrls: false }])
  assert.equal(await db.incident.count(), 0)
  assert.equal(await db.incidentComment.count(), 0)
  assert.equal(await db.incidentEvent.count(), 0)
  assert.equal(await db.incidentCounter.count(), 0)
  await scoped(reporter, workspaces[0], async tx => {
    assert.deepEqual((await tx.incident.findMany()).map(row => row.id), [own.id])
    assert.deepEqual((await tx.incidentComment.findMany()).map(row => row.body), ['Public reply'])
    assert.ok((await tx.incidentEvent.findMany()).every(row => row.visibility === 'PUBLIC'))
    assert.equal((await tx.incident.updateMany({ where: { id: own.id }, data: { title: 'Forbidden' } })).count, 0)
    assert.deepEqual(await tx.$queryRaw`SELECT id FROM public.incident_assignees()`, [])
  })
  await scoped(foreign, workspaces[0], async tx => {
    assert.equal(await tx.incident.count(), 0)
    assert.deepEqual(await tx.$queryRaw`SELECT id FROM public.incident_assignees()`, [])
  })
  await assert.rejects(scoped(agent, workspaces[0], tx => tx.incident.update({
    where: { id: own.id }, data: { assigneeId: foreign.id },
  })), { code: 'P2003' })

  // Separate physical connections compete for the same incident version.
  const contenders = await Promise.all([
    request(ownPath, admin, 'PATCH', { version: 2, priority: 'P1' }),
    request(ownPath, agent, 'PATCH', { version: 2, priority: 'P4' }),
  ])
  assert.deepEqual(contenders.map(result => result.status).sort(), [200, 409])
  const winner = contenders.find(result => result.status === 200).data.incident
  assert.equal(winner.version, 3)
  assert.equal((await expect(200, ownPath, admin)).data.incident.priority, winner.priority)
  const afterRace = (await expect(200, ownPath + '/events', admin)).data.events
  assert.equal(afterRace.filter(event => event.type === 'CLASSIFICATION_CHANGED').length, 2)

  await expect(200, ownPath, agent, 'PATCH', { version: 3, status: 'IN_PROGRESS' })
  assert.deepEqual(await ids(mine, agent), [own.id])
  await expect(400, ownPath, agent, 'PATCH', { version: 4, status: 'RESOLVED' })
  await expect(200, ownPath, agent, 'PATCH', { version: 4, status: 'RESOLVED', resolution: 'Restored service' })
  assert.deepEqual(await ids(mine, agent), [])
  const refreshed = (await expect(200, ownPath, reporter)).data.incident
  assert.equal(refreshed.status, 'RESOLVED')
  assert.equal(refreshed.resolution, 'Restored service')
  const history = (await expect(200, ownPath + '/events', reporter)).data.events
  assert.equal(history.filter(event => event.type === 'STATUS_CHANGED').length, 3)
  assert.ok(!history.some(event => event.type === 'INTERNAL_NOTE_ADDED'))
  await expect(200, ownPath, admin, 'PATCH', { version: 5, status: 'CLOSED' })
  assert.deepEqual(await ids(mine, agent), [])
  await expect(400, ownPath, agent, 'PATCH', { version: 6, status: 'IN_PROGRESS' })
  await expect(200, ownPath, agent, 'PATCH', { version: 6, status: 'IN_PROGRESS', reason: 'Issue recurred', assigneeId: null })
  assert.deepEqual(await ids(unassigned, agent), [second.id, own.id])

  // Make the history write fail inside the real transaction and check the incident and number roll back.
  await assert.rejects(scoped(reporter, workspaces[0], tx => {
    const failingTx = { ...tx, incident: tx.incident, $queryRaw: tx.$queryRaw.bind(tx), incidentEvent: {
      create: async () => { throw new Error('Simulated history failure') },
    } }
    return createIncident(failingTx, { organizationId: workspaces[0], userId: reporter.id, role: 'REPORTER' },
      { title: 'Must roll back', description: 'Test' })
  }), /Simulated history failure/)
  const parallel = await Promise.all(Array.from({ length: 6 }, (_, index) => incident(aIncidents, reporter, 'Parallel ' + index)))
  assert.deepEqual(parallel.map(row => row.number).sort(), ['INC-0003', 'INC-0004', 'INC-0005', 'INC-0006', 'INC-0007', 'INC-0008'])
  for (let index = 0; index < 20; index++) await incident(aIncidents, reporter, 'Pagination ' + index)
  const first = (await expect(200, aIncidents, agent)).data
  assert.equal(first.incidents.length, 25)
  const rest = (await expect(200, aIncidents + '?before=' + first.nextCursor, agent)).data
  assert.equal(rest.nextCursor, null)
  assert.equal(new Set([...first.incidents, ...rest.incidents].map(row => row.id)).size, 28)

  const expected = { 'my-active': [], 'unassigned-active': [] }
  for (let index = 0; index < 52; index++) {
    const row = await incident(aIncidents, reporter, 'Paged queue ' + index)
    const owned = index % 2 === 0
    await expect(200, aIncidents + '/' + row.id, agent, 'PATCH', {
      version: 1, category: 'HARDWARE', ...(owned && { assigneeId: agent.id }),
    })
    expected[owned ? 'my-active' : 'unassigned-active'].unshift(row.id)
  }
  for (const [preset, expectedIds] of Object.entries(expected)) {
    const path = aIncidents + '?category=HARDWARE&queue=' + preset
    const page = (await expect(200, path, agent)).data
    assert.equal(page.incidents.length, 25)
    assert.ok(page.nextCursor)
    const tail = (await expect(200, path + '&before=' + page.nextCursor, agent)).data
    assert.equal(tail.nextCursor, null)
    assert.deepEqual([...page.incidents, ...tail.incidents].map(row => row.id), expectedIds)
  }
  await expect(204, '/auth/logout', agent, 'POST')
  await expect(401, mine, agent)
  await expect(401, unassigned, agent)
  await owner.$transaction(async tx => {
    await setContext(tx, 'resolveiq.user_id', admin.id)
    assert.equal((await tx.session.updateMany({ where: { userId: admin.id }, data: { expiresAt: new Date(0) } })).count, 1)
  })
  await expect(401, mine, admin)
  console.log('PASS: scoped staff queues, identity, workflow, filters, and interleaved pagination.')

  await expect(204, '/auth/logout', reporter, 'POST')
  await expect(401, ownPath, reporter)
  console.log('PASS: incident lifecycle, assignment, roles, RLS, tenant and reporter isolation, private activity, and revoked sessions.')
  console.log('PASS: concurrent numbering, version conflicts, single history write per winning edit, transaction rollback, and pagination.')
} finally {
  try {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    for (const id of workspaces) {
      await withWorkspace(owner, id, tx => tx.organization.delete({ where: { id } }))
    }
    for (const id of users) {
      await owner.$transaction(async tx => {
        await setContext(tx, 'resolveiq.user_id', id)
        await tx.user.delete({ where: { id } })
      })
    }
  } finally {
    await Promise.all([db.$disconnect(), owner.$disconnect()])
  }
}
