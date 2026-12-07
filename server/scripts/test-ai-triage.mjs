import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { once } from 'node:events'
import { parseEnv } from 'node:util'
import { PrismaClient } from '@prisma/client'
import { createApp } from '../src/app.ts'
import { createMockProvider } from '../src/ai/mock-provider.ts'
import { readTriageRuntime, triageFingerprint } from '../src/ai/triage-runtime.ts'
import { reviewRecommendation } from '../src/ai/triage-service.ts'
import { setContext } from '../src/db/context.ts'
import { withWorkspace } from '../src/db/workspace.ts'

const ownerUrl = parseEnv(readFileSync(new URL('../.env.migrate', import.meta.url), 'utf8')).DATABASE_URL
const appUrl = new URL(process.env.DATABASE_URL)
const migrationUrl = new URL(ownerUrl)
for (const [url, role] of [[appUrl, 'resolveiq_app'], [migrationUrl, 'resolveiq_migrate']]) {
  assert.ok(url.protocol === 'postgresql:' && url.hostname === '127.0.0.1' &&
    url.port === '55432' && url.pathname === '/resolveiq' && url.username === role,
  'Run this fixture suite only against the dedicated local ResolveIQ database.')
}
appUrl.searchParams.set('connection_limit', '6')
const db = new PrismaClient({ datasourceUrl: appUrl.toString() })
const owner = new PrismaClient({ datasourceUrl: ownerUrl })
const fixture = createMockProvider()
const calls = []
let badPriority = false
let pauseCategory
let blocked = false
const runtime = {
  model: 'fixture-model',
  allowsInput: () => !blocked,
  provider: {
    async generate(kind, input) {
      calls.push([kind, { ...input }])
      if (kind === 'categorization' && pauseCategory) await pauseCategory(input)
      if (kind === 'priority' && badPriority) return { priority: 'P0', secret: 'raw-model-text' }
      return fixture.generate(kind, input)
    },
  },
}
const server = createApp(db, randomBytes(32).toString('hex'), false, runtime).listen(0, '127.0.0.1')
const password = randomBytes(18).toString('hex')
const users = []
const workspaces = []

try {
  await once(server, 'listening')
  const base = `http://127.0.0.1:${server.address().port}/api`
  async function request(path, user, method = 'GET', body) {
    const headers = { 'Content-Type': 'application/json', 'X-ResolveIQ-Request': '1' }
    if (user) headers.Cookie = user.cookie
    const response = await fetch(base + path, { method, headers, body: body && JSON.stringify(body) })
    const data = response.headers.get('content-type')?.includes('application/json') ? await response.json() : undefined
    return { status: response.status, data, cookie: response.headers.get('set-cookie')?.split(';')[0] }
  }
  async function expect(status, path, user, method, body) {
    const result = await request(path, user, method, body)
    assert.equal(result.status, status, `${method ?? 'GET'} ${path}`)
    return result
  }
  async function register(displayName) {
    const { data, cookie } = await expect(201, '/auth/register', null, 'POST',
      { displayName, email: `ai-test-${randomUUID()}@example.test`, password })
    users.push(data.user.id)
    return { ...data.user, cookie }
  }
  async function workspace(user) {
    const { data } = await expect(201, '/workspaces', user, 'POST', { name: 'Synthetic AI tests' })
    workspaces.push(data.workspace.id)
    return data.workspace.id
  }
  async function incident(org, user, title = 'Demo application error') {
    const description = 'A single synthetic account cannot launch the demo.'
    const prefix = '/workspaces/' + org + '/incidents'
    const { data } = await expect(201, prefix, user, 'POST', { title, description })
    return { ...data.incident, path: prefix + '/' + data.incident.id }
  }
  function ai(record) { return record.path + '/ai/recommendations' }
  function review(record, draft) { return ai(record) + '/' + draft.id + '/review' }
  async function generate(record, user, status = 201) {
    const { data } = await expect(status, ai(record), user, 'POST', { version: record.version })
    return data
  }
  async function current(record, user) {
    return (await expect(200, record.path, user)).data.incident
  }
  async function scoped(user, organizationId, callback) {
    return db.$transaction(async tx => {
      await setContext(tx, 'resolveiq.user_id', user.id)
      await setContext(tx, 'resolveiq.workspace_id', organizationId)
      return callback(tx)
    })
  }

  const admin = await register('AI test admin')
  const agent = await register('AI test agent')
  const reporter = await register('AI test reporter')
  const foreign = await register('AI test other workspace admin')
  const org = await workspace(admin)
  const outside = await workspace(foreign)
  for (const [user, role] of [[agent, 'AGENT'], [reporter, 'REPORTER']]) {
    await expect(201, '/workspaces/' + org + '/members', admin, 'POST', { email: user.email, role })
  }
  const ticket = await incident(org, reporter)
  const other = await incident(outside, foreign)
  await expect(201, ticket.path + '/comments', agent, 'POST', { body: 'PRIVATE-NOTE-SENTINEL', visibility: 'INTERNAL' })
  await expect(401, ai(ticket), null)
  await expect(403, ai(ticket), reporter)
  await generate(ticket, reporter, 403)
  await expect(404, ai(ticket), foreign)
  await generate(ticket, foreign, 404)
  await expect(400, ai(ticket), agent, 'POST', { version: 1, prompt: 'Injected prompt' })
  blocked = true
  await generate(ticket, agent, 403)
  assert.equal(calls.length, 0)
  blocked = false
  const invalid = await incident(org, reporter, 'Test malformed model output')
  badPriority = true
  const invalidResponse = await generate(invalid, admin, 502)
  assert.ok(!JSON.stringify(invalidResponse).includes('raw-model-text'))
  assert.deepEqual((await expect(200, ai(invalid), admin)).data.recommendations, [])
  badPriority = false
  calls.length = 0
  const result = await generate(ticket, agent)
  const category = result.recommendations.find(item => item.kind === 'CATEGORY')
  const priority = result.recommendations.find(item => item.kind === 'PRIORITY')
  assert.deepEqual(category.suggestion, await fixture.generate('categorization', { title: ticket.title, description: ticket.description }))
  assert.deepEqual(priority.suggestion, await fixture.generate('priority', { title: ticket.title, description: ticket.description }))
  assert.deepEqual(calls, [
    ['categorization', { title: ticket.title, description: ticket.description }],
    ['priority', { title: ticket.title, description: ticket.description }],
  ])
  assert.ok(!JSON.stringify(result).includes('PRIVATE-NOTE-SENTINEL') && !JSON.stringify(result).includes('fixture-model'))
  assert.equal((await generate(ticket, agent, 200)).recommendations.length, 2)
  assert.equal(calls.length, 2)
  const original = await current(ticket, admin)
  assert.deepEqual([original.version, original.category, original.priority, original.status, original.assigneeId, original.resolution],
    [1, 'OTHER', 'P3', 'OPEN', null, null])
  assert.deepEqual((await expect(200, ticket.path + '/events', reporter)).data.events.map(event => event.type), ['CREATED'])
  console.log('PASS: category and priority drafts, cache, invalid-output rollback, and internal-note exclusion.')

  await expect(403, review(ticket, category), reporter, 'POST', { decision: 'ACCEPTED', version: 1 })
  await expect(404, review(ticket, category), foreign, 'POST', { decision: 'ACCEPTED', version: 1 })
  await expect(404, review(other, category), foreign, 'POST', { decision: 'ACCEPTED', version: 1 })
  await expect(400, review(ticket, category), admin, 'POST', { decision: 'EDITED_ACCEPTED', value: 'P1', version: 1 })
  const accepted = (await expect(200, review(ticket, category), admin, 'POST', { decision: 'ACCEPTED', version: 1 })).data
  assert.equal(accepted.incident.category, 'SOFTWARE')
  assert.equal(accepted.incident.version, 2)
  assert.equal(accepted.recommendation.review.reviewerId, admin.id)
  assert.equal(accepted.recommendation.review.decision, 'ACCEPTED')
  assert.deepEqual(accepted.recommendation.suggestion, category.suggestion)
  await expect(409, review(ticket, category), admin, 'POST', { decision: 'REJECTED', version: 2 })
  await expect(409, review(ticket, priority), agent, 'POST', { decision: 'EDITED_ACCEPTED', value: 'P2', version: 1 })
  const edited = (await expect(200, review(ticket, priority), agent, 'POST',
    { decision: 'EDITED_ACCEPTED', value: 'P2', version: 2 })).data
  assert.equal(edited.incident.priority, 'P2')
  assert.equal(edited.recommendation.review.acceptedValue, 'P2')
  assert.equal(edited.recommendation.review.reviewerId, agent.id)
  assert.deepEqual(edited.recommendation.suggestion, priority.suggestion)
  assert.equal(edited.incident.version, 3)
  assert.deepEqual([edited.incident.status, edited.incident.assigneeId, edited.incident.resolution], ['OPEN', null, null])
  const timeline = (await expect(200, ticket.path + '/events', agent)).data.events
  assert.equal(timeline.filter(event => event.type === 'CLASSIFICATION_CHANGED' && event.visibility === 'INTERNAL').length, 2)
  const rejection = await incident(org, reporter, 'Test rejection')
  const rejectedDraft = (await generate(rejection, agent)).recommendations.find(item => item.kind === 'CATEGORY')
  const rejected = (await expect(200, review(rejection, rejectedDraft), agent, 'POST',
    { decision: 'REJECTED', version: 1 })).data
  assert.equal(rejected.recommendation.review.decision, 'REJECTED')
  assert.equal(rejected.recommendation.review.acceptedValue, null)
  assert.equal(rejected.incident.version, 1)
  assert.equal(rejected.incident.category, 'OTHER')
  console.log('PASS: Agent and Admin reviews, Reporter and cross-workspace denials, accept, edit, reject and private history.')

  const concurrent = await incident(org, reporter, 'Concurrent review fixture')
  const contested = (await generate(concurrent, agent)).recommendations.find(item => item.kind === 'CATEGORY')
  const contenders = await Promise.all([
    request(review(concurrent, contested), admin, 'POST', { decision: 'ACCEPTED', version: 1 }),
    request(review(concurrent, contested), agent, 'POST', { decision: 'REJECTED', version: 1 }),
  ])
  assert.deepEqual(contenders.map(response => response.status).sort(), [200, 409])
  const persisted = (await expect(200, ai(concurrent), admin)).data.recommendations.find(item => item.id === contested.id)
  assert.equal(persisted.review.decision, contenders.find(response => response.status === 200).data.recommendation.review.decision)

  const stale = await incident(org, reporter, 'Text edited after generation')
  const staleDraft = (await generate(stale, admin)).recommendations.find(item => item.kind === 'CATEGORY')
  const changed = (await expect(200, stale.path, agent, 'PATCH', { version: 1, title: 'New incident text' })).data.incident
  await expect(409, review(stale, staleDraft), agent, 'POST', { decision: 'ACCEPTED', version: changed.version })
  await generate(stale, agent, 409)
  console.log('PASS: duplicate and simultaneous review protection, expected-version checks, and changed-source protection.')

  const rollback = await incident(org, reporter, 'Audit rollback fixture')
  const rollbackDraft = (await generate(rollback, agent)).recommendations.find(item => item.kind === 'CATEGORY')
  await assert.rejects(scoped(agent, org, tx => {
    const failingTx = new Proxy(tx, {
      get(target, key) {
        if (key === 'incidentAiReview') return { create: async () => { throw new Error('Simulated audit write failure') } }
        return Reflect.get(target, key)
      },
    })
    return reviewRecommendation(failingTx, { organizationId: org, userId: agent.id, role: 'AGENT' },
      rollback.id, rollbackDraft.id, { decision: 'ACCEPTED', version: 1 })
  }), /Simulated audit write failure/)
  assert.equal((await current(rollback, admin)).version, 1)
  assert.equal((await current(rollback, admin)).category, 'OTHER')
  assert.equal((await expect(200, rollback.path + '/events', admin)).data.events.length, 1)
  assert.equal((await expect(200, ai(rollback), admin)).data.recommendations.find(item => item.id === rollbackDraft.id).review, null)
  assert.equal(await db.incidentAiRecommendation.count(), 0)
  assert.equal(await db.incidentAiReview.count(), 0)
  for (const [user, target] of [[reporter, org], [foreign, org], [foreign, outside]]) {
    await scoped(user, target, async tx => {
      assert.equal(await tx.incidentAiRecommendation.count(), 0)
      assert.equal(await tx.incidentAiReview.count(), 0)
    })
  }
  await scoped(agent, org, async tx => {
    const [grants] = await tx.$queryRaw`SELECT
      has_table_privilege(current_user, 'public.incident_ai_recommendations', 'UPDATE,DELETE,TRUNCATE') AS change_drafts,
      has_table_privilege(current_user, 'public.incident_ai_reviews', 'UPDATE,DELETE,TRUNCATE') AS change_reviews`
    assert.deepEqual(grants, { change_drafts: false, change_reviews: false })
    const saved = await tx.incidentAiRecommendation.findUniqueOrThrow({ where: { id: category.id } })
    assert.deepEqual(saved.suggestion, category.suggestion)
    assert.equal(saved.model, runtime.model)
    assert.equal(saved.promptVersion, 'triage-v1')
    assert.equal(saved.requesterId, agent.id)
  })
  console.log('PASS: incident, classification event and review roll back together; forced RLS and immutable original suggestions.')

  const gate = await incident(org, reporter, 'Session revoked while awaiting AI')
  let release
  let entered
  const paused = new Promise(resolve => { release = resolve })
  const started = new Promise(resolve => { entered = resolve })
  pauseCategory = async () => { entered(); await paused }
  const pending = request(ai(gate), agent, 'POST', { version: 1 })
  try {
    await Promise.race([started, pending.then(() => { throw new Error('Provider did not receive the expected request') })])
    await expect(204, '/auth/logout', agent, 'POST')
  } finally {
    release()
    pauseCategory = undefined
  }
  assert.equal((await pending).status, 401)
  assert.deepEqual((await expect(200, ai(gate), admin)).data.recommendations, [])

  const synthetic = { title: 'Reviewed demo', description: 'Example only' }
  const key = triageFingerprint(synthetic)
  const liveOptions = readTriageRuntime({
    AI_PROVIDER: 'gemini', GEMINI_API_KEY: 'synthetic-test-key',
    GEMINI_TEXT_MODEL: 'gemini-demo-text', GEMINI_EMBEDDING_MODEL: 'gemini-embedding-demo',
    GEMINI_APPROVED_INPUTS: [org, gate.id, key].join(':'),
  })
  assert.equal(liveOptions.allowsInput(org, gate.id, key), true)
  assert.equal(liveOptions.allowsInput(outside, gate.id, key), false)
  assert.equal(liveOptions.allowsInput(org, gate.id, triageFingerprint({ ...synthetic, title: 'Changed' })), false)
  console.log('PASS: authorization is rechecked after provider work, and live egress approval binds workspace, incident and exact input.')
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
