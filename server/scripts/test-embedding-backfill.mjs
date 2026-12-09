import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createApp } from '../src/app.ts'
import { incidentEmbeddingInputFormatVersion, fingerprintIncidentText } from '../src/ai/embedding-provider.ts'
import { mockEmbeddingProvider } from '../src/ai/mock-embedding-provider.ts'
import { setContext } from '../src/db/context.ts'
import { withWorkspace } from '../src/db/workspace.ts'
import { connectIsolatedFixtureDatabases } from './isolated-db.mjs'

const { db, owner } = await connectIsolatedFixtureDatabases(6)
const workspaces = []
const users = []
const servers = new Set()
const secret = randomBytes(32).toString('hex')
const password = randomBytes(18).toString('hex')
const inputs = []
let clockOffset = 0
let pause
let fail
let failWrite = false
let downgraded

const appDb = db.$extends({ query: {
  membership: { async findFirst({ args, query }) {
    const member = await query(args)
    return member && member.userId === downgraded ? { ...member, role: 'AGENT' } : member
  } },
  embeddingBackfillItem: { async update({ args, query }) {
    if (failWrite && args.data.state === 'REFRESHED') throw new Error('Synthetic outcome persistence failure')
    return query(args)
  } },
} })

async function listen(mutationLimit = 150) {
  const server = createApp(appDb, secret, false, null, undefined, {
    mutationLimit, now: () => new Date(Date.now() + clockOffset),
    async embed(text) {
      inputs.push(text)
      if (pause) await pause()
      if (fail === 'transient') throw new Error('Synthetic provider failure with private text')
      if (fail === 'invalid') return []
      return mockEmbeddingProvider.embed(text)
    },
  }).listen(0, '127.0.0.1')
  servers.add(server)
  await once(server, 'listening')
  const base = `http://127.0.0.1:${server.address().port}/api`
  return {
    async close() {
      await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
      servers.delete(server)
    },
    async call(status, path, actor, body, useHeader = true) {
      const method = body === undefined ? 'GET' : 'POST'
      const headers = { 'Content-Type': 'application/json' }
      if (useHeader) headers['X-ResolveIQ-Request'] = '1'
      if (actor) headers.Cookie = actor.cookie
      const response = await fetch(base + path, { method, headers,
        body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(8000) })
      assert.ok([status].flat().includes(response.status), `${method} ${path}: expected ${status}, received ${response.status}`)
      const data = response.headers.get('content-type')?.includes('application/json') ? await response.json() : undefined
      return { data, status: response.status, cookie: response.headers.get('set-cookie')?.split(';')[0] }
    },
  }
}

function scoped(actor, workspaceId, run) {
  return withWorkspace(db, workspaceId, async tx => {
    await setContext(tx, 'resolveiq.user_id', actor.id)
    return run(tx)
  })
}

try {
  let app = await listen()
  const otherApp = await listen()
  const call = (...args) => app.call(...args)
  async function register(displayName) {
    const email = `backfill-test-${randomUUID()}@example.test`
    const { data, cookie } = await call(201, '/auth/register', null, { displayName, email, password })
    users.push(data.user.id)
    return { ...data.user, cookie }
  }
  async function workspace(actor) {
    const { data } = await call(201, '/workspaces', actor, { name: 'Synthetic backfill workspace' })
    workspaces.push(data.workspace.id)
    return data.workspace.id
  }
  const ws = id => `/workspaces/${id}`
  const backfills = id => `${ws(id)}/embedding-backfills`
  const recover = (actor, id, status = 200, transport = app) => transport.call(status, backfills(id) + '/recovery', actor)
  async function start(actor, workspaceId, body = {}, transport = app) {
    const { data } = await transport.call(200, backfills(workspaceId), actor, body)
    return `${backfills(workspaceId)}/${data.job.id}`
  }
  async function act(path, actor, action, incidentIds, status = 200, transport = app) {
    return (await transport.call(status, path + '/actions', actor, { action, ...(incidentIds && { incidentIds }) })).data
  }
  async function approve(path, actor, items, status = 200, transport = app) {
    return (await transport.call(status, path + '/actions', actor, {
      action: 'approve', items: items.map(({ incidentId, reviewToken }) => ({ incidentId, reviewToken })),
    })).data
  }
  async function reviewItems(path, actor, transport = app) {
    return (await transport.call(200, path + '/review', actor)).data.items
  }
  async function incident(actor, workspaceId, title) {
    const { data } = await call(201, ws(workspaceId) + '/incidents', actor, { title, description: 'Synthetic description.' })
    return data.incident
  }
  const admin = await register('Backfill admin')
  const reviewer = await register('Backfill second reviewer')
  const agent = await register('Backfill agent')
  const reporter = await register('Backfill reporter')
  const foreign = await register('Backfill foreign admin')
  const home = await workspace(admin)
  const outside = await workspace(foreign)
  await withWorkspace(owner, home, tx => tx.membership.create({
    data: { organizationId: home, userId: reviewer.id, role: 'ADMIN' },
  }))
  for (const [user, role] of [[agent, 'AGENT'], [reporter, 'REPORTER']]) {
    await call(201, ws(home) + '/members', admin, { email: user.email, role })
  }

  const jobs = await Promise.all([start(admin, home), start(admin, home, {}, otherApp)])
  assert.equal(jobs[0], jobs[1])
  const emptyJob = jobs[0]
  assert.equal((await act(emptyJob, admin, 'prepare')).job.state, 'COMPLETED')
  const first = await incident(reporter, home, 'Synthetic initial title')
  const foreignIncident = await incident(foreign, outside, 'Foreign marker')
  const firstPath = `${ws(home)}/incidents/${first.id}`
  await call(201, firstPath + '/comments', admin, { body: 'PRIVATE-NOTE-MARKER', visibility: 'INTERNAL' })
  await scoped(admin, home, tx => tx.incident.update({ where: { id: first.id }, data: { resolution: 'PRIVATE-RESOLUTION-MARKER' } }))
  const job = await start(admin, home)
  const foreignJob = await start(foreign, outside)

  await call(401, job, null)
  for (const actor of [agent, reporter]) {
    await call(403, job, actor)
    await call(403, backfills(home), actor, {})
    await call(403, job + '/review', actor)
    await act(job, actor, 'prepare', undefined, 403)
  }
  await call(404, job, foreign)
  await call(404, backfills(home) + '/' + foreignJob.split('/').at(-1), admin)
  await call(404, backfills(home), admin, { continueFromJobId: foreignJob.split('/').at(-1) })
  await call(403, job + '/actions', admin, { action: 'prepare' }, false)
  await call(400, job + '/actions', admin, { action: 'approve', incidentIds: [first.id] })
  const dummyApproval = { incidentId: first.id, reviewToken: 'A'.repeat(43) }
  await approve(job, admin, [dummyApproval, dummyApproval], 400)
  await approve(job, admin, [{ ...dummyApproval, incidentId: foreignIncident.id }], 404)
  for (const actor of [agent, reporter, foreign]) {
    assert.equal(await scoped(actor, home, tx => tx.embeddingBackfillJob.count()), 0)
    assert.equal(await scoped(actor, home, tx => tx.embeddingBackfillItem.count()), 0)
  }
  assert.equal(await db.embeddingBackfillJob.count(), 0)
  const security = await db.$queryRaw`
    SELECT c.relname, c.relrowsecurity AS rls, c.relforcerowsecurity AS forced, row_security_active(c.oid) AS active,
           pg_get_userbyid(c.relowner) AS owner, has_table_privilege(c.oid, 'DELETE') AS can_delete,
           has_table_privilege(c.oid, 'TRUNCATE') AS can_truncate,
           has_column_privilege(c.oid, 'organization_id', 'UPDATE') AS can_move
    FROM pg_class c WHERE c.oid IN ('public.embedding_backfill_jobs'::regclass, 'public.embedding_backfill_items'::regclass)
  `
  assert.equal(security.length, 2)
  for (const row of security) assert.deepEqual({ ...row, relname: undefined }, { relname: undefined,
    rls: true, forced: true, active: true, owner: 'resolveiq_migrate', can_delete: false, can_truncate: false, can_move: false })
  console.log('PASS: Admin-only API, request header, tenant denials, forced RLS, and restricted grants.')

  const prepared = (await act(job, admin, 'prepare')).job
  assert.equal(prepared.scanned, 1)
  assert.equal(prepared.counts.REVIEW, 1)
  assert.equal(await scoped(admin, home, tx => tx.embeddingBackfillItem.count()), 1)
  for (const actor of [agent, reporter, foreign]) {
    assert.equal(await scoped(actor, home, tx => tx.embeddingBackfillItem.count()), 0)
  }
  await assert.rejects(scoped(admin, home, tx => tx.embeddingBackfillItem.create({
    data: { organizationId: home, jobId: prepared.id, incidentId: foreignIncident.id, fingerprint: 'a'.repeat(64) },
  })), { code: 'P2003' })
  assert.doesNotMatch(JSON.stringify(prepared), /fingerprint|title|description|embeddingModel|leaseToken|reviewToken|Synthetic initial title/i)
  const [review] = await reviewItems(job, admin)
  const { reviewToken, ...reviewedText } = review
  assert.match(reviewToken, /^[A-Za-z0-9_-]{43}$/)
  assert.notEqual(reviewToken, fingerprintIncidentText(first))
  assert.deepEqual(reviewedText, { incidentId: first.id, number: first.number, changed: false, title: first.title, description: first.description })
  await act(job, admin, 'advance')
  assert.deepEqual(inputs, [])
  await approve(job, admin, [dummyApproval], 409)
  await approve(job, admin, [review])
  await approve(job, admin, [review])
  await scoped(admin, home, tx => tx.incident.update({ where: { id: first.id },
    data: { description: 'Edited synthetic description.', version: { increment: 1 } } }))
  assert.equal((await act(job, admin, 'advance')).job.counts.NEEDS_REVIEW, 1)
  assert.deepEqual(inputs, [])
  assert.deepEqual(await reviewItems(job, admin), [{ incidentId: first.id, number: first.number, changed: true }])
  await approve(job, admin, [review], 409)
  await act(job, reviewer, 'prepare', undefined, 200, otherApp)
  const [newReview] = await reviewItems(job, reviewer, otherApp)
  assert.equal(newReview.description, 'Edited synthetic description.')
  assert.notEqual(newReview.reviewToken, review.reviewToken)
  await approve(job, admin, [review], 409)
  assert.equal((await call(200, job, admin)).data.job.counts.REVIEW, 1)
  await act(job, admin, 'advance')
  assert.deepEqual(inputs, [])
  await approve(job, admin, [newReview], 409)
  await approve(job, reviewer, [newReview])
  await approve(job, admin, [review], 409)
  console.log('PASS: a second Admin can prepare and approve the new revision; stale and cross-reviewer approvals return 409.')
  failWrite = true
  try {
    await act(job, admin, 'advance', undefined, 500)
  } finally {
    failWrite = false
  }
  assert.equal(await scoped(admin, home, tx => tx.incidentEmbedding.count({ where: { incidentId: first.id } })), 0)
  assert.equal((await call(200, job, admin)).data.job.counts.APPROVED, 1)
  assert.equal((await act(job, admin, 'advance')).job.state, 'COMPLETED')
  assert.deepEqual(inputs, [first.title + '\nEdited synthetic description.', first.title + '\nEdited synthetic description.'])
  assert.equal(await scoped(admin, home, tx => tx.incidentEmbedding.count({ where: { incidentId: first.id } })), 1)
  console.log('PASS: review binds current text, stale approval cannot generate, and cache write rolls back with its outcome.')

  const second = await incident(reporter, home, 'Synthetic retry and restart')
  const retryJob = await start(admin, home)
  await act(retryJob, admin, 'prepare')
  await approve(retryJob, admin, await reviewItems(retryJob, admin))
  fail = 'transient'
  let status = (await act(retryJob, admin, 'advance')).job
  assert.equal(status.retryWaiting, 1)
  const attemptsBefore = inputs.length
  await act(retryJob, admin, 'retry')
  assert.equal(inputs.length, attemptsBefore)
  clockOffset += 6500
  status = (await act(retryJob, admin, 'retry')).job
  assert.equal(status.retryWaiting, 1)
  clockOffset += 32_000
  status = (await act(retryJob, admin, 'retry')).job
  assert.equal(status.state, 'COMPLETED')
  assert.deepEqual(status.failures, [{ code: 'PROVIDER_UNAVAILABLE', count: 1 }])
  assert.doesNotMatch(JSON.stringify(status), /private text/)
  fail = undefined
  const restartJob = await start(admin, home)
  await act(restartJob, admin, 'prepare')
  await approve(restartJob, admin, await reviewItems(restartJob, admin))
  await scoped(admin, home, tx => tx.embeddingBackfillJob.update({
    where: { id: restartJob.split('/').at(-1) },
    data: { leaseToken: randomUUID(), leaseExpiresAt: new Date(Date.now() + clockOffset + 30_000), updatedAt: new Date(Date.now() + clockOffset) },
  }))
  await app.close()
  app = await listen()
  assert.equal(await start(admin, home), restartJob)
  await act(restartJob, admin, 'advance', undefined, 409)
  clockOffset += 31_000
  assert.equal((await act(restartJob, admin, 'advance')).job.state, 'COMPLETED')
  console.log('PASS: bounded retries, persisted approval, restart recovery and expired lease reclamation.')

  async function whileGenerating(path, run, expectedStatus) {
    let enter
    let release
    const entered = new Promise(resolve => { enter = resolve })
    const resume = new Promise(resolve => { release = resolve })
    pause = async () => { enter(); await resume }
    const pending = act(path, admin, 'advance', undefined, expectedStatus)
    try {
      await Promise.race([entered, pending.then(() => { throw new Error('Mock generation was not reached') })])
      await run()
    } finally {
      pause = undefined
      release()
    }
    return pending
  }
  const third = await incident(reporter, home, 'Synthetic cancellation')
  const cancelled = await start(admin, home)
  await act(cancelled, admin, 'prepare')
  await approve(cancelled, admin, await reviewItems(cancelled, admin))
  const cancelledResult = await whileGenerating(cancelled, async () => {
    await act(cancelled, admin, 'advance', undefined, 409, otherApp)
    assert.equal((await act(cancelled, admin, 'cancel', undefined, 200, otherApp)).job.state, 'CANCELLED')
  }, 200)
  assert.equal(cancelledResult.job.state, 'CANCELLED')
  assert.deepEqual((await recover(admin, home)).data, { job: null })
  await call(409, backfills(home), admin, { continueFromJobId: cancelledResult.job.id })
  assert.equal(await scoped(admin, home, tx => tx.incidentEmbedding.count({ where: { incidentId: third.id } })), 0)

  const revoked = await start(admin, home)
  await act(revoked, admin, 'prepare')
  await approve(revoked, admin, await reviewItems(revoked, admin))
  await whileGenerating(revoked, () => call(204, '/auth/logout', admin, {}), 401)
  const signedIn = await call(200, '/auth/login', null, { email: admin.email, password })
  admin.cookie = signedIn.cookie
  assert.equal(await scoped(admin, home, tx => tx.incidentEmbedding.count({ where: { incidentId: third.id } })), 0)
  clockOffset += 31_000
  try {
    await whileGenerating(revoked, () => { downgraded = admin.id }, 403)
  } finally {
    downgraded = undefined
  }
  assert.equal(await scoped(admin, home, tx => tx.incidentEmbedding.count({ where: { incidentId: third.id } })), 0)
  clockOffset += 31_000
  assert.equal((await act(revoked, admin, 'advance')).job.state, 'COMPLETED')
  console.log('PASS: overlapping requests cannot claim the same batch; cancellation, real logout, and simulated downgrade block late writes.')

  const bounded = await workspace(admin)
  const fixtureText = { title: 'Synthetic cache hit', description: 'Bounded planning fixture' }
  await scoped(admin, bounded, async tx => {
    await tx.incident.createMany({ data: Array.from({ length: 251 }, (_, index) => ({
      ...fixtureText, organizationId: bounded, reporterId: admin.id, number: index + 1,
    })) })
    await tx.$executeRaw`
      INSERT INTO public.incident_embeddings (id, organization_id, incident_id, embedding, embedding_model, input_format_version, source_text_fingerprint)
      SELECT gen_random_uuid(), organization_id, id, array_fill(1::real, ARRAY[768]), ${mockEmbeddingProvider.model},
        ${incidentEmbeddingInputFormatVersion}, ${fingerprintIncidentText(fixtureText)}
      FROM public.incidents WHERE organization_id = ${bounded}::uuid AND number <= 250
    `
  })
  const boundedJob = await start(admin, bounded)
  assert.equal((await act(boundedJob, admin, 'prepare')).job.scanned, 20)
  for (let i = 0; i < 12; i++) status = (await act(boundedJob, admin, 'prepare')).job
  assert.equal(status.scanned, 250)
  assert.equal(status.state, 'COMPLETED')
  assert.equal(status.canContinue, true)
  const checkpoint = status.id
  await withWorkspace(owner, bounded, tx => tx.membership.createMany({ data: [
    { organizationId: bounded, userId: agent.id, role: 'AGENT' },
    { organizationId: bounded, userId: reporter.id, role: 'REPORTER' },
  ] }))
  await recover(agent, bounded, 403)
  await recover(reporter, bounded, 403)
  await recover(foreign, bounded, 404)
  await recover(null, bounded, 401)
  const recovered = (await recover(admin, bounded, 200, otherApp)).data.job
  assert.equal(recovered.id, checkpoint)
  assert.equal(recovered.canContinue, true)
  assert.doesNotMatch(JSON.stringify(recovered), /fingerprint|reviewToken|leaseToken|Synthetic cache hit/)
  await call(409, backfills(bounded), admin, {})
  const competing = await Promise.all([
    call([200, 409], backfills(bounded), admin, { continueFromJobId: checkpoint }),
    otherApp.call([200, 409], backfills(bounded), admin, { continueFromJobId: checkpoint }),
  ])
  assert.deepEqual(competing.map(result => result.status).sort(), [200, 409])
  const resumedId = competing.find(result => result.status === 200).data.job.id
  const resumed = `${backfills(bounded)}/${resumedId}`
  assert.notEqual(resumedId, checkpoint)
  const active = (await recover(admin, bounded)).data.job
  assert.equal(active.id, resumedId)
  assert.equal(active.canContinue, false)
  await call(409, backfills(bounded), admin, { continueFromJobId: checkpoint })
  const storedContinuation = await scoped(admin, bounded, tx => tx.embeddingBackfillJob.findUniqueOrThrow({ where: { id: resumedId } }))
  assert.deepEqual([storedContinuation.cursor, storedContinuation.watermark], [250, 251])
  assert.equal(await scoped(admin, bounded, tx => tx.embeddingBackfillJob.count({ where: { state: 'OPEN' } })), 1)
  assert.equal((await act(resumed, admin, 'prepare')).job.scanned, 1)
  const finalReview = (await call(200, resumed + '/review', admin)).data.items
  assert.deepEqual(finalReview.map(row => row.number), ['INC-0251'])
  await approve(resumed, admin, finalReview)
  assert.equal((await act(resumed, admin, 'advance')).job.state, 'COMPLETED')
  assert.deepEqual((await recover(admin, bounded)).data, { job: null })
  await call(409, backfills(bounded), admin, { continueFromJobId: checkpoint })
  await call(409, backfills(bounded), admin, { continueFromJobId: resumedId })
  console.log('PASS: Admin recovery finds the saved checkpoint, serializes concurrent starts, and processes incident 251 without restarting the sweep.')

  const uncachedWorkspace = await workspace(admin)
  await scoped(admin, uncachedWorkspace, tx => tx.incident.createMany({ data: Array.from({ length: 22 }, (_, index) => ({
    title: `Synthetic uncached ${index}`, description: 'Batch-bound fixture',
    organizationId: uncachedWorkspace, reporterId: admin.id, number: index + 1,
  })) }))
  const queueJob = await start(admin, uncachedWorkspace)
  for (let i = 0; i < 2; i++) {
    const prepared = (await act(queueJob, admin, 'prepare')).job
    assert.equal(prepared.scanned, 10 * (i + 1))
    const page = (await call(200, queueJob + '/review', admin)).data.items
    assert.equal(page.length, 10)
    await approve(queueJob, admin, page)
  }
  assert.equal((await act(queueJob, admin, 'advance')).job.counts.REFRESHED, 10)
  assert.equal((await act(queueJob, admin, 'advance')).job.counts.REFRESHED, 20)
  await act(queueJob, admin, 'prepare')
  const lastPage = (await call(200, queueJob + '/review', admin)).data.items
  assert.equal(lastPage.length, 2)
  await act(queueJob, admin, 'skip', [lastPage[0].incidentId])
  await approve(queueJob, admin, [lastPage[1]])
  fail = 'invalid'
  try {
    const completed = (await act(queueJob, admin, 'advance')).job
    assert.equal(completed.state, 'COMPLETED')
    assert.equal(completed.counts.SKIPPED, 1)
    assert.equal(completed.retryWaiting, 0)
    assert.deepEqual(completed.failures, [{ code: 'INVALID_RESPONSE', count: 1 }])
  } finally {
    fail = undefined
  }
  assert.equal(await scoped(admin, uncachedWorkspace, tx => tx.incidentEmbedding.count()), 20)
  console.log('PASS: review and advance each cap batches at 10, skip writes nothing, and invalid output is terminal.')

  const limitedApp = await listen(6)
  for (let i = 0; i < 6; i++) await start(admin, bounded, {}, limitedApp)
  await limitedApp.call(429, backfills(home), admin, {})
  await start(foreign, outside, {}, limitedApp)
  console.log('PASS: planning caps rows even in a fully cached workspace, continuation is scoped, and account limits span workspaces.')
} finally {
  try {
    for (const server of servers) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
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
    console.log('PASS: guarded synthetic fixtures removed on port 55433.')
  } finally {
    await Promise.all([db.$disconnect(), owner.$disconnect()])
  }
}
