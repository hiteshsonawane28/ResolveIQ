import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { compileFunction } from 'node:vm'
import { buildSync } from 'esbuild'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { initialBackfillState, runEmbeddingBackfill } from '../src/incidents/embeddingBackfillRequests.ts'
import { createRequestScope, createSessionState } from '../src/lib/requestScope.ts'

const { outputFiles: [bundle] } = buildSync({
  entryPoints: [fileURLToPath(new URL('../src/incidents/EmbeddingBackfill.tsx', import.meta.url))],
  bundle: true, write: false, platform: 'node', packages: 'external', format: 'cjs',
})
const module = { exports: {} }
compileFunction(bundle.text, ['require', 'module', 'exports'])(createRequire(import.meta.url), module, module.exports)
const { EmbeddingBackfill, EmbeddingBackfillView } = module.exports

const workspace = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
const otherWorkspace = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'
const jobId = 'cccccccc-cccc-cccc-cccc-cccccccccccc'
const incidentId = 'dddddddd-dddd-dddd-dddd-dddddddddddd'
const otherIncident = 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee'
const token = 'R'.repeat(43)
const base = `/api/workspaces/${workspace}/embedding-backfills`
const job = { id: jobId, state: 'OPEN', scanned: 0, scanComplete: false, canContinue: false,
  running: false, retryWaiting: 0, counts: {}, failures: [] }
const item = { incidentId, number: 'INC-0001', title: 'Synthetic <unsafe>', description: 'Reviewed text', changed: false, reviewToken: token }

function render(state, props = {}) {
  return renderToStaticMarkup(createElement(EmbeddingBackfillView, {
    state, selected: [], confirmCancel: false, onSelect: assert.fail, onConfirmCancel: assert.fail, onCommand: assert.fail, ...props,
  }))
}

function mockNetwork(t) {
  const calls = []
  t.mock.method(globalThis, 'fetch', (url, options) => new Promise(resolve => {
    calls.push({ url, options, reply: (body, status = 200) => resolve(Response.json(body, { status })) })
  }))
  return calls
}

function harness(scope = createRequestScope(), expire = assert.fail) {
  let state = initialBackfillState
  return {
    get state() { return state },
    send(command, id = workspace, requests = scope) {
      return runEmbeddingBackfill(requests, id, command, patch => { state = { ...state, ...patch } }, expire)
    },
  }
}

test('only workspace Admins see the panel and it starts closed', () => {
  const props = { workspaceId: workspace, route: { hash: '#workspace/' + workspace + '/incidents' },
    session: createSessionState().start(), onSessionExpired: assert.fail }
  assert.match(renderToStaticMarkup(createElement(EmbeddingBackfill, { ...props, role: 'ADMIN' })), /<summary>Embedding backfill<\/summary>/)
  for (const role of ['AGENT', 'REPORTER', 'UNKNOWN']) {
    assert.equal(renderToStaticMarkup(createElement(EmbeddingBackfill, { ...props, role })), '')
  }
})

test('reopening or reloading with no in-memory job discovers the saved continuation', async t => {
  const calls = mockNetwork(t)
  const completed = { ...job, state: 'COMPLETED', scanned: 250, scanComplete: true, canContinue: true }
  for (let visit = 0; visit < 3; visit++) {
    const scope = createRequestScope()
    const panel = harness(scope)
    assert.doesNotMatch(render(panel.state), /Start new sweep/)
    const recovering = panel.send({ action: 'discover' })
    assert.equal(calls.at(-1).url, base + '/recovery')
    assert.equal(calls.at(-1).options.method, 'GET')
    calls.at(-1).reply({ job: completed })
    await recovering
    assert.match(render(panel.state), /Continue remaining incidents/)
    assert.doesNotMatch(render(panel.state), /Start new sweep/)
    if (visit === 2) {
      const continuing = panel.send({ action: 'start', continueFromJobId: panel.state.job.id })
      assert.deepEqual(JSON.parse(calls.at(-1).options.body), { continueFromJobId: jobId })
      calls.at(-1).reply({ error: 'Another Admin already continued.' }, 409)
      await continuing
      assert.match(render(panel.state), /Check for saved backfill/)
      assert.doesNotMatch(render(panel.state), /Continue remaining incidents|Start new sweep/)
    }
    scope.deactivate()
  }
})

test('stale recovery from another workspace cannot make its continuation available', async t => {
  const calls = mockNetwork(t)
  const old = createRequestScope()
  const panel = harness(old)
  const first = panel.send({ action: 'discover' })
  old.deactivate()
  const second = panel.send({ action: 'discover' }, otherWorkspace, createRequestScope())
  assert.ok(calls[0].options.signal.aborted)
  assert.equal(calls[1].url, `/api/workspaces/${otherWorkspace}/embedding-backfills/recovery`)
  calls[1].reply({ job: null })
  await second
  calls[0].reply({ job: { ...job, state: 'COMPLETED', scanned: 250, scanComplete: true, canContinue: true } })
  await first
  assert.match(render(panel.state), /Start new sweep/)
  assert.doesNotMatch(render(panel.state), /Continue remaining incidents/)
})

test('start and prepare use the scoped API, display a safe review, and approve only the selected token', async t => {
  const calls = mockNetwork(t)
  const panel = harness()
  const starting = panel.send({ action: 'start' })
  await panel.send({ action: 'start' })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, base)
  assert.equal(calls[0].options.method, 'POST')
  assert.equal(calls[0].options.headers['X-ResolveIQ-Request'], '1')
  assert.deepEqual(JSON.parse(calls[0].options.body), {})
  assert.match(render(panel.state), /Updating backfill/)
  calls[0].reply({ job })
  await starting
  const preparing = panel.send({ action: 'prepare', jobId })
  assert.equal(calls[1].url, `${base}/${jobId}/actions`)
  assert.deepEqual(JSON.parse(calls[1].options.body), { action: 'prepare' })
  calls[1].reply({ job: { ...job, scanned: 2, counts: { REVIEW: 2 }, leaseToken: 'secret-lease' } })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(calls[2].url, `${base}/${jobId}/review`)
  assert.equal(calls[2].options.method, 'GET')
  calls[2].reply({ items: [{ ...item, fingerprint: 'private-fingerprint' },
    { ...item, incidentId: otherIncident, number: 'INC-0002', changed: true, title: 'Private stale text' }] })
  await preparing
  const html = render(panel.state, { selected: [incidentId] })
  assert.match(html, /Synthetic &lt;unsafe&gt;/)
  assert.match(html, /INC-0002/)
  assert.match(html, /Text changed/)
  assert.doesNotMatch(html, /secret-lease|private-fingerprint|Private stale text|R{43}/)
  assert.match(render(panel.state), /disabled="">Approve selected text/)
  assert.doesNotMatch(html, /disabled="">Approve selected text/)
  assert.match(render(panel.state, { selected: [otherIncident] }), /disabled="">Approve selected text/)
  const approving = panel.send({ action: 'approve', jobId, items: [{ incidentId, reviewToken: panel.state.review[0].reviewToken }] })
  assert.deepEqual(JSON.parse(calls[3].options.body), { action: 'approve', items: [{ incidentId, reviewToken: token }] })
  assert.deepEqual(panel.state.review, [])
  calls[3].reply({ job: { ...job, counts: { APPROVED: 1 } } })
  await approving
  assert.match(render(panel.state), /Process approved batch/)
})

test('resume, status refresh, retries, skip, cancellation and continuation send only their expected fields', async t => {
  const calls = mockNetwork(t)
  const panel = harness()
  const cases = [
    [{ action: 'start' }, base, {}],
    [{ action: 'refresh', jobId }, `${base}/${jobId}`, undefined],
    [{ action: 'advance', jobId }, `${base}/${jobId}/actions`, { action: 'advance' }],
    [{ action: 'retry', jobId }, `${base}/${jobId}/actions`, { action: 'retry' }],
    [{ action: 'skip', jobId, incidentIds: [incidentId] }, `${base}/${jobId}/actions`, { action: 'skip', incidentIds: [incidentId] }],
    [{ action: 'cancel', jobId }, `${base}/${jobId}/actions`, { action: 'cancel' }],
    [{ action: 'start', continueFromJobId: jobId }, base, { continueFromJobId: jobId }],
  ]
  for (const [command, url, body] of cases) {
    const pending = panel.send(command)
    const call = calls.at(-1)
    assert.equal(call.url, url)
    assert.equal(call.options.method, body === undefined ? 'GET' : 'POST')
    assert.deepEqual(call.options.body && JSON.parse(call.options.body), body)
    call.reply({ job })
    await pending
  }
  const active = render({ ...initialBackfillState, job: { ...job, running: true, counts: { APPROVED: 2 }, retryWaiting: 1 } }, { confirmCancel: true })
  assert.match(active, /A batch is running/)
  assert.match(active, /1 item is waiting to retry/)
  assert.match(active, /disabled="">Process approved batch/)
  assert.match(active, /Confirm cancellation/)
  assert.match(render({ ...initialBackfillState, job: { ...job, state: 'COMPLETED', canContinue: true } }), /Continue remaining incidents/)
  assert.match(render({ ...initialBackfillState, job: { ...job, scanComplete: true } }), /Finish backfill/)
})

test('a stale approval clears review tokens and reports conflicts and rate limits safely', async t => {
  const calls = mockNetwork(t)
  const panel = harness()
  const starting = panel.send({ action: 'start' })
  calls[0].reply({ job: { ...job, counts: { REVIEW: 1 } } })
  await new Promise(resolve => setImmediate(resolve))
  calls[1].reply({ items: [item] })
  await starting
  const stale = panel.send({ action: 'approve', jobId, items: [{ incidentId, reviewToken: token }] })
  calls[2].reply({ error: 'private incident contents' }, 409)
  await stale
  assert.deepEqual(panel.state.review, [])
  assert.equal(panel.state.pending, false)
  assert.match(render(panel.state), /prepare and review the current text again/)
  const retry = panel.send({ action: 'prepare', jobId })
  calls[3].reply({ error: 'private rate detail' }, 429)
  await retry
  assert.match(render(panel.state), /Wait before trying again/)
  assert.doesNotMatch(render(panel.state), /private rate detail/)
})

test('late responses after a workspace switch or session change do not publish results or expire a newer session', async t => {
  const calls = mockNetwork(t)
  let expired = 0
  const sessions = createSessionState()
  const firstSession = sessions.start()
  const oldWorkspace = createRequestScope(() => true, firstSession.signal)
  const panel = harness(oldWorkspace, error => { assert.equal(error.message, 'Sign in to continue.'); expired++ })
  const first = panel.send({ action: 'start' })
  oldWorkspace.deactivate()
  assert.equal(calls[0].options.signal.aborted, true)
  const newWorkspace = createRequestScope(() => true, firstSession.signal)
  const second = panel.send({ action: 'start' }, otherWorkspace, newWorkspace)
  assert.match(calls[1].url, new RegExp(otherWorkspace))
  calls[0].reply({ job: { ...job, scanned: 99, counts: { REVIEW: 1 } } })
  await first
  assert.equal(calls.length, 2)
  assert.equal(panel.state.pending, true)
  calls[1].reply({ job: { ...job, scanned: 2 } })
  await second
  assert.equal(panel.state.job.scanned, 2)
  const obsolete = panel.send({ action: 'refresh', jobId }, otherWorkspace, newWorkspace)
  const current = sessions.start()
  calls[2].reply({ error: 'old session' }, 401)
  await obsolete
  assert.equal(expired, 0)
  const unauthorized = panel.send({ action: 'start' }, workspace, createRequestScope(() => true, current.signal))
  calls[3].reply({ error: 'secret error text' }, 401)
  await unauthorized
  assert.equal(expired, 1)
  assert.equal(panel.state.job, undefined)
})

test('malformed job or review responses cannot publish unsafe metadata or approval candidates', async t => {
  const calls = mockNetwork(t)
  const panel = harness()
  const wrongJob = panel.send({ action: 'refresh', jobId })
  calls[0].reply({ job: { ...job, id: '../other-job' } })
  await wrongJob
  assert.equal(panel.state.job, undefined)
  assert.equal(calls.length, 1)
  const reviewed = panel.send({ action: 'start' })
  calls[1].reply({ job: { ...job, counts: { REVIEW: 1 } } })
  await new Promise(resolve => setImmediate(resolve))
  calls[2].reply({ items: [{ ...item, reviewToken: 'bad' }] })
  await reviewed
  assert.deepEqual(panel.state.review, [])
  assert.match(render(panel.state), /Could not complete the backfill request/)
})
