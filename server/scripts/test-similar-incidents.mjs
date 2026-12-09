import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { createApp } from '../src/app.ts'
import { generateIncidentEmbedding, prepareIncidentEmbeddingText } from '../src/ai/embedding-provider.ts'
import { readCurrentEmbedding, saveIncidentEmbedding } from '../src/ai/incident-embedding.ts'
import { mockEmbeddingProvider } from '../src/ai/mock-embedding-provider.ts'
import { setContext } from '../src/db/context.ts'
import { withWorkspace } from '../src/db/workspace.ts'
import { connectIsolatedFixtureDatabases } from './isolated-db.mjs'

const { db, owner } = await connectIsolatedFixtureDatabases(4)
const workspaces = []
const users = []
const providerInputs = []
const password = randomBytes(18).toString('hex')
let pauseEmbedding
let malformedId
let malformedReads = 0
let downgrade
const candidateLimit = 10
const candidateReads = []

// The database rejects malformed vectors. Corrupt only one fixture result after the real scoped query.
const appDb = db.$extends({ query: {
  membership: {
    async findFirst({ args, query }) {
      const membership = await query(args)
      if (downgrade && membership?.userId === downgrade.userId && membership.organizationId === downgrade.organizationId) {
        return { ...membership, role: 'REPORTER' }
      }
      return membership
    },
  },
  async $queryRaw({ args, query }) {
    const rows = await query(args)
    if (args.sql.includes('JOIN public.incidents')) candidateReads.push(rows.map(({ id }) => id))
    if (!malformedId || !Array.isArray(rows)) return rows
    return rows.map(row => {
      if (row.id !== malformedId || !Object.hasOwn(row, 'embedding')) return row
      malformedReads++
      return { ...row, embedding: [NaN] }
    })
  },
} })
const server = createApp(appDb, randomBytes(32).toString('hex'), false, undefined, {
  candidateLimit,
  async embed(text) {
    providerInputs.push(text)
    if (pauseEmbedding) await pauseEmbedding()
    return mockEmbeddingProvider.embed(text)
  },
}).listen(0, '127.0.0.1')

try {
  await once(server, 'listening')
  const base = `http://127.0.0.1:${server.address().port}/api`
  async function request(path, user, method = 'GET', body, includeRequestHeader = true) {
    const headers = { 'Content-Type': 'application/json' }
    if (includeRequestHeader) headers['X-ResolveIQ-Request'] = '1'
    if (user) headers.Cookie = user.cookie
    const response = await fetch(base + path, {
      method, headers, body: body && JSON.stringify(body), signal: AbortSignal.timeout(8000),
    })
    const data = method !== 'HEAD' && response.headers.get('content-type')?.includes('application/json') ? await response.json() : undefined
    return { status: response.status, data, cookie: response.headers.get('set-cookie')?.split(';')[0], allow: response.headers.get('allow') }
  }
  async function expect(status, path, user, method, body) {
    const result = await request(path, user, method, body)
    assert.equal(result.status, status, `${method ?? 'GET'} ${path}`)
    return result
  }
  async function register(displayName) {
    const { data, cookie } = await expect(201, '/auth/register', null, 'POST',
      { displayName, email: `similar-test-${randomUUID()}@example.test`, password })
    users.push(data.user.id)
    return { ...data.user, cookie }
  }
  async function workspace(user) {
    const { data } = await expect(201, '/workspaces', user, 'POST', { name: 'Synthetic similarity tests' })
    workspaces.push(data.workspace.id)
    return data.workspace.id
  }
  async function incident(organizationId, user, title) {
    const prefix = `/workspaces/${organizationId}/incidents`
    const description = 'Synthetic access failure on a test device.'
    const { data } = await expect(201, prefix, user, 'POST', { title, description })
    return { ...data.incident, organizationId, path: `${prefix}/${data.incident.id}` }
  }
  function similar(record) { return record.path + '/ai/similar' }
  function scoped(user, organizationId, callback) {
    return db.$transaction(async tx => {
      await setContext(tx, 'resolveiq.user_id', user.id)
      await setContext(tx, 'resolveiq.workspace_id', organizationId)
      return callback(tx)
    })
  }
  const admin = await register('Similarity test admin')
  const agent = await register('Similarity test agent')
  const reporter = await register('Similarity test reporter')
  const foreign = await register('Similarity test foreign admin')
  const home = await workspace(admin)
  const outside = await workspace(foreign)
  for (const [user, role] of [[agent, 'AGENT'], [reporter, 'REPORTER']]) {
    await expect(201, `/workspaces/${home}/members`, admin, 'POST', { email: user.email, role })
  }
  const source = await incident(home, reporter, 'Demo sign-in fails')
  const other = await incident(outside, foreign, 'Foreign-title-marker')
  await expect(401, similar(source), null)
  await expect(403, similar(source), reporter)
  await expect(404, similar(source), foreign)
  await expect(404, similar(other), agent)
  await expect(404, similar({ path: `/workspaces/${home}/incidents/${other.id}` }), agent)
  await expect(400, similar(source) + '?limit=10', agent)
  assert.equal(providerInputs.length, 0)
  console.log('PASS: unauthenticated 401, Reporter 403, cross-workspace 404 and unsupported query 400.')

  const head = await request(similar(source), agent, 'HEAD')
  assert.equal(head.status, 405)
  assert.equal(head.allow, 'GET')
  assert.equal((await request(similar(source), agent, 'GET', undefined, false)).status, 403)
  assert.equal(providerInputs.length, 0)
  assert.equal(await scoped(admin, home, tx => tx.incidentEmbedding.count({ where: { incidentId: source.id } })), 0)
  console.log('PASS: HEAD and GET without the request header cannot call the mock or populate the cache.')

  const prepared = prepareIncidentEmbeddingText(source)
  const queryVector = await generateIncidentEmbedding(mockEmbeddingProvider, prepared.text)
  async function seed(record, user, embedding, options = {}) {
    const { inputFormatVersion, sourceTextFingerprint } = prepareIncidentEmbeddingText(record)
    const key = { organizationId: record.organizationId, incidentId: record.id,
      inputFormatVersion, embeddingModel: mockEmbeddingProvider.model, ...options }
    await scoped(user, record.organizationId, tx => saveIncidentEmbedding(tx, key, sourceTextFingerprint, embedding))
  }
  await seed(other, foreign, queryVector)
  await expect(201, source.path + '/comments', agent, 'POST', { body: 'Private-source-marker', visibility: 'INTERNAL' })
  await scoped(admin, home, tx => tx.incident.update({ where: { id: source.id }, data: { resolution: 'Source-resolution-marker' } }))
  assert.deepEqual((await expect(200, similar(source), agent)).data, { matches: [] })
  assert.deepEqual((await expect(200, similar(source), admin)).data, { matches: [] })
  assert.deepEqual(providerInputs, [prepared.text])
  const cached = await scoped(admin, home, tx => tx.incidentEmbedding.findFirstOrThrow({ where: { incidentId: source.id } }))
  assert.equal(cached.sourceTextFingerprint, prepared.sourceTextFingerprint)
  const cacheEntry = await scoped(admin, home, tx => readCurrentEmbedding(tx, cached, prepared.sourceTextFingerprint))
  assert.deepEqual(cacheEntry?.embedding, queryVector)
  console.log('PASS: Agent and Admin can search, empty result is valid, and the source cache uses title and description only.')

  const orthogonalIndex = queryVector.findIndex(value => value === 0)
  assert.notEqual(orthogonalIndex, -1)
  const norm = Math.hypot(...queryVector)
  const ranked = []
  for (const cosine of [0.45, 0.15, 0.93, -0.7, 0.77, 0.68, 0.56]) {
    const record = await incident(home, admin, `Ranking fixture "é"\t🧪 ${cosine}`)
    const vector = queryVector.map((value, index) => value / norm * cosine +
      (index === orthogonalIndex ? Math.sqrt(1 - cosine ** 2) : 0))
    await seed(record, admin, vector)
    ranked.push({ record, cosine })
  }
  const { record: top } = ranked.find(({ cosine }) => cosine === 0.93)
  await expect(201, top.path + '/comments', agent, 'POST', { body: 'Private-match-marker', visibility: 'INTERNAL' })
  await scoped(admin, home, tx => tx.incident.update({ where: { id: top.id }, data: { resolution: 'Match-resolution-marker' } }))
  const history = (await expect(200, top.path + '/events', agent)).data.events
  assert.ok(history.some(({ visibility }) => visibility === 'INTERNAL'))

  const stale = await incident(home, admin, 'Stale fixture')
  await seed(stale, admin, queryVector)
  await expect(200, stale.path, agent, 'PATCH', { version: stale.version, title: 'Changed fixture title' })
  await seed(await incident(home, admin, 'Wrong model fixture'), admin, queryVector, { embeddingModel: 'other-model' })
  await seed(await incident(home, admin, 'Wrong format fixture'), admin, queryVector, { inputFormatVersion: prepared.inputFormatVersion + 1 })
  const malformed = await incident(home, admin, 'Malformed vector fixture')
  await seed(malformed, admin, queryVector)
  malformedId = malformed.id

  const expected = ranked.sort((a, b) => b.cosine - a.cosine).slice(0, 5)
  for (const user of [agent, admin]) {
    const { data } = await expect(200, similar(source), user)
    assert.deepEqual(Object.keys(data), ['matches'])
    assert.deepEqual(data.matches.map(({ id }) => id), expected.map(({ record }) => record.id))
    for (const [index, { similarity, ...summary }] of data.matches.entries()) {
      const { record, cosine } = expected[index]
      const { id, number, title, status, category, priority } = record
      assert.deepEqual(summary, { id, number, title, status, category, priority })
      assert.ok(Math.abs(similarity - (1 + cosine) / 2) < 1e-6)
    }
  }
  assert.equal(malformedReads, 2)
  assert.deepEqual(providerInputs, [prepared.text])
  console.log('PASS: exact top five, source and foreign exclusions, stale/model/format filters, malformed-vector skip, and metadata-only results.')

  for (let i = 0; i < 6; i++) {
    const record = await incident(home, admin, `Bounded pool fixture ${i}`)
    await seed(record, admin, queryVector.map(value => -value))
    ranked.push({ record, cosine: -1 })
  }
  const byId = (left, right) => left.localeCompare(right)
  const firstIds = [...ranked.map(({ record }) => record.id), malformed.id].sort(byId).slice(0, candidateLimit)
  const boundedTop = ranked.filter(({ record }) => firstIds.includes(record.id))
    .sort((a, b) => b.cosine - a.cosine || byId(a.record.id, b.record.id)).slice(0, 5)
  const bounded = (await expect(200, similar(source), admin)).data
  assert.deepEqual(candidateReads.at(-1), firstIds)
  assert.ok(candidateReads.every(ids => ids.length <= candidateLimit))
  assert.deepEqual(bounded.matches.map(({ id }) => id), boundedTop.map(({ record }) => record.id))
  console.log(`PASS: database returns at most ${candidateLimit} eligible candidates, and ranking returns the top five from that pool.`)

  async function whileEmbedding(record, user, status, action) {
    let release
    let enter
    const resume = new Promise(resolve => { release = resolve })
    const entered = new Promise(resolve => { enter = resolve })
    pauseEmbedding = async () => { enter(); await resume }
    const pending = request(similar(record), user)
    try {
      await Promise.race([entered, pending.then(() => { throw new Error('Mock embedding was not reached') })])
      await action()
    } finally {
      pauseEmbedding = undefined
      release()
    }
    assert.equal((await pending).status, status)
    const staff = record.organizationId === home ? admin : foreign
    assert.equal(await scoped(staff, record.organizationId, tx =>
      tx.incidentEmbedding.count({ where: { incidentId: record.id } })), 0)
  }

  const edited = await incident(home, reporter, 'Concurrent edit fixture')
  await whileEmbedding(edited, agent, 409, () =>
    expect(200, edited.path, admin, 'PATCH', { version: edited.version, title: 'Title edited during mock work' }))
  const fingerprint = await incident(home, reporter, 'Fingerprint recheck fixture')
  await whileEmbedding(fingerprint, agent, 409, () => scoped(admin, home, tx => tx.incident.update({
    where: { id: fingerprint.id }, data: { description: 'Text edited without changing the version.' },
  })))
  console.log('PASS: a concurrent version or fingerprint change returns 409 and does not save a stale embedding.')

  async function whileSourceLocked(record, user, status, action) {
    let acquired
    let release
    const locked = new Promise(resolve => { acquired = resolve })
    const resume = new Promise(resolve => { release = resolve })
    const blocker = scoped(admin, home, async tx => {
      await tx.$queryRaw`SELECT id FROM public.incidents WHERE organization_id = ${home}::uuid AND id = ${record.id}::uuid FOR UPDATE`
      const [{ pid }] = await tx.$queryRaw`SELECT pg_backend_pid() AS pid`
      acquired(pid)
      await resume
    })
    const pid = await Promise.race([locked, blocker.then(() => { throw new Error('Fixture source lock was not held') })])
    const pending = request(similar(record), user)
    try {
      const deadline = Date.now() + 2500
      while (true) {
        const [{ waiting }] = await db.$queryRaw`SELECT EXISTS (
          SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND ${pid}::integer = ANY(pg_blocking_pids(pid))
        ) AS waiting`
        if (waiting) break
        assert.ok(Date.now() < deadline, 'Search did not wait on the real source row lock')
        await delay(20)
      }
      await action()
    } finally {
      release()
      await blocker
    }
    const result = await pending
    assert.equal(result.status, status)
    if (status !== 200) {
      assert.deepEqual(Object.keys(result.data), ['error'])
      assert.equal(await scoped(admin, home, tx => tx.incidentEmbedding.count({ where: { incidentId: record.id } })), 0)
    }
    return result.data
  }

  const [editedMatch, updatedMatch] = boundedTop.map(entry => entry.record)
  const newPriority = updatedMatch.priority === 'P1' ? 'P2' : 'P1'
  const afterEdit = await whileSourceLocked(source, admin, 200, async () => {
    const current = (await expect(200, editedMatch.path, admin)).data.incident
    await expect(200, editedMatch.path, admin, 'PATCH', { version: current.version, title: 'Candidate changed during search' })
    const second = (await expect(200, updatedMatch.path, admin)).data.incident
    await expect(200, updatedMatch.path, admin, 'PATCH', { version: second.version, priority: newPriority })
  })
  assert.ok(!afterEdit.matches.some(match => match.id === editedMatch.id), 'Edited text invalidates the candidate embedding')
  assert.equal(afterEdit.matches.find(match => match.id === updatedMatch.id)?.priority, newPriority)
  assert.equal(afterEdit.matches.length, 5)
  console.log('PASS: candidate text and priority edits committed during the source lock wait are reflected in the final ranked matches.')

  const downgraded = await incident(home, reporter, 'Post-lock role downgrade fixture')
  try {
    // Memberships have no UPDATE grant or policy. Simulate the changed role at the real lookup boundary.
    await whileSourceLocked(downgraded, agent, 403, () => { downgrade = { userId: agent.id, organizationId: home } })
    await expect(200, '/auth/me', agent)
    await expect(200, downgraded.path, admin)
  } finally {
    downgrade = undefined
  }
  console.log('PASS: post-lock revalidation rejects a simulated role downgrade while the session, workspace and source still exist.')

  const lockActor = await register('Source lock revocation test agent')
  await expect(201, `/workspaces/${home}/members`, admin, 'POST', { email: lockActor.email, role: 'AGENT' })
  const lockRevoked = await incident(home, reporter, 'Post-lock revocation fixture')
  await whileSourceLocked(lockRevoked, lockActor, 401, () => expect(204, '/auth/logout', lockActor, 'POST'))
  console.log('PASS: real logout while search waits on a source row lock returns 401 without writing or returning matches.')

  const revoked = await incident(home, reporter, 'Revoked session fixture')
  await whileEmbedding(revoked, agent, 401, () => expect(204, '/auth/logout', agent, 'POST'))
  await expect(401, similar(source), agent)
  console.log('PASS: session revoked during provider work returns 401 without storing an embedding.')

  const limited = await register('Similarity limit test agent')
  await expect(201, `/workspaces/${home}/members`, admin, 'POST', { email: limited.email, role: 'AGENT' })
  await expect(201, `/workspaces/${outside}/members`, foreign, 'POST', { email: limited.email, role: 'AGENT' })
  const slow = await incident(home, reporter, 'Search concurrency fixture')
  let enterLimit
  let releaseLimit
  const limitEntered = new Promise(resolve => { enterLimit = resolve })
  const limitResume = new Promise(resolve => { releaseLimit = resolve })
  pauseEmbedding = async () => { enterLimit(); await limitResume }
  const activeSearch = request(similar(slow), limited)
  try {
    await Promise.race([limitEntered, activeSearch.then(() => { throw new Error('Mock embedding was not reached') })])
    for (const record of [source, other]) {
      const { data } = await expect(429, similar(record), limited)
      assert.deepEqual(data, { error: 'Similar incident search is busy. Try again shortly.' })
    }
    await expect(200, similar(source), admin)
  } finally {
    pauseEmbedding = undefined
    releaseLimit()
  }
  assert.equal((await activeSearch).status, 200)
  for (let i = 0; i < 9; i++) await expect(200, similar(i % 2 === 0 ? source : other), limited)
  for (const record of [source, other]) {
    const { data } = await expect(429, similar(record), limited)
    assert.deepEqual(data, { error: 'Too many similar incident searches. Try again later.' })
  }
  console.log('PASS: per-account concurrency and rate limits apply across workspace IDs and spare other accounts.')

  const additionalStaff = []
  for (let i = 0; i < 3; i++) {
    const user = await register(`Process concurrency test agent ${i}`)
    await expect(201, `/workspaces/${home}/members`, admin, 'POST', { email: user.email, role: 'AGENT' })
    additionalStaff.push(user)
  }
  const homeSlow = await incident(home, reporter, 'Process limit home fixture')
  const outsideSlow = await incident(outside, foreign, 'Process limit foreign fixture')
  const firstSlow = await incident(home, reporter, 'Process limit first agent fixture')
  const secondSlow = await incident(home, reporter, 'Process limit second agent fixture')
  const [first, second, overflow] = additionalStaff
  let enteredAll
  let releaseAll
  let enteredCount = 0
  const allEntered = new Promise(resolve => { enteredAll = resolve })
  const allResume = new Promise(resolve => { releaseAll = resolve })
  pauseEmbedding = async () => {
    if (++enteredCount === 4) enteredAll()
    await allResume
  }
  const holders = [[homeSlow, admin], [outsideSlow, foreign], [firstSlow, first], [secondSlow, second]]
    .map(([record, user]) => request(similar(record), user))
  try {
    await Promise.race([allEntered, ...holders.map(pending => pending.then(() => { throw new Error('Search exited before reaching the process limit') }))])
    const { data } = await expect(429, similar(source), overflow)
    assert.deepEqual(data, { error: 'Similar incident search is busy. Try again shortly.' })
  } finally {
    pauseEmbedding = undefined
    releaseAll()
    assert.deepEqual((await Promise.all(holders)).map(result => result.status), [200, 200, 200, 200])
  }
  await expect(200, similar(source), overflow)
  console.log('PASS: a fifth concurrent search is denied across accounts and workspaces, then succeeds after release.')

  const removedWorkspace = await incident(outside, foreign, 'Membership recheck fixture')
  await whileEmbedding(removedWorkspace, foreign, 404, async () => {
    await withWorkspace(owner, outside, tx => tx.organization.delete({ where: { id: outside } }))
    workspaces.splice(workspaces.indexOf(outside), 1)
  })
  await expect(200, '/auth/me', foreign)
  console.log('PASS: membership lost during provider work returns 404 while the session remains valid.')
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
      })
    }
    console.log('PASS: synthetic fixtures cleaned up on isolated port 55433.')
  } finally {
    await Promise.all([db.$disconnect(), owner.$disconnect()])
  }
}
