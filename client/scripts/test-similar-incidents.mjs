import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { compileFunction } from 'node:vm'
import { buildSync } from 'esbuild'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { incidentLocation } from '../src/incidents/model.ts'
import { findSimilarIncidents } from '../src/incidents/similarIncidentSearch.ts'
import { api } from '../src/lib/api.ts'
import { createRequestScope, createSessionState } from '../src/lib/requestScope.ts'

// Vite already ships esbuild. Render the real JSX in memory without a browser or test dependency.
const { outputFiles: [bundle] } = buildSync({
  entryPoints: [fileURLToPath(new URL('../src/incidents/SimilarIncidents.tsx', import.meta.url))],
  bundle: true, write: false, platform: 'node', packages: 'external', format: 'cjs',
})
const module = { exports: {} }
compileFunction(bundle.text, ['require', 'module', 'exports'])(createRequire(import.meta.url), module, module.exports)
const { SimilarIncidents, SimilarIncidentsView } = module.exports

const workspace = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
const otherWorkspace = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'
const currentIncident = 'cccccccc-cccc-cccc-cccc-cccccccccccc'
const selectedIncident = 'dddddddd-dddd-dddd-dddd-dddddddddddd'
const back = `#workspace/${workspace}/incidents`
const path = `/workspaces/${workspace}/incidents/${currentIncident}`
const hit = { id: selectedIncident, number: 'INC-0042', title: 'Notebook sign-in', status: 'IN_PROGRESS', category: 'ACCESS', priority: 'P2', similarity: 0.856 }

function render(state) {
  return renderToStaticMarkup(createElement(SimilarIncidentsView, { state, back, onSearch: assert.fail }))
}

function network(t) {
  const pending = []
  t.mock.method(globalThis, 'fetch', (url, options) => new Promise((resolve, reject) => {
    // Deliver even after cancellation to ensure the request scope protects the UI independently.
    pending.push({ url, options, respond: (body, status = 200) => resolve(Response.json(body, { status })), reject })
  }))
  return pending
}

function search(scope = createRequestScope(), source = path, expire = assert.fail) {
  const states = []
  return { states, submit: () => findSimilarIncidents(scope, source, state => states.push(state), expire) }
}

test('only Agent and Admin roles see the action and heading', () => {
  const props = { path, back, route: { hash: `${back}/${currentIncident}` }, session: createSessionState().start(), onSessionExpired: assert.fail }
  for (const role of ['AGENT', 'ADMIN']) {
    const html = renderToStaticMarkup(createElement(SimilarIncidents, { ...props, role }))
    assert.match(html, /<h3 id="[^"]+">Similar incidents<\/h3>/)
    assert.match(html, /<button type="button">Find Similar Incidents<\/button>/)
  }
  for (const role of ['REPORTER', 'UNKNOWN']) {
    assert.equal(renderToStaticMarkup(createElement(SimilarIncidents, { ...props, role })), '')
  }
})

test('search uses the active incident endpoint, protects GET, and suppresses duplicate clicks while loading', async t => {
  const calls = network(t)
  const { states, submit } = search()
  const pending = submit()
  await submit()
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, `/api${path}/ai/similar`)
  assert.equal(calls[0].options.method, 'GET')
  assert.equal(calls[0].options.headers['X-ResolveIQ-Request'], '1')
  assert.equal(calls[0].options.body, undefined)
  assert.equal(calls[0].options.credentials ?? 'same-origin', 'same-origin')
  const loading = render(states.at(-1))
  assert.match(loading, /<button[^>]+disabled=""[^>]*>Searching…/)
  assert.match(loading, /role="status"[^>]*>Searching for similar incidents/)
  calls[0].respond({ matches: [] })
  await pending
  const empty = render(states.at(-1))
  assert.match(empty, /No compatible cached similar incidents were found/)
  assert.match(empty, /<button type="button">Find Similar Incidents/)

  const ordinary = api('/workspaces')
  assert.equal(calls[1].options.headers, undefined)
  calls[1].respond({ workspaces: [] })
  await ordinary
})

test('safe match fields render in API order with percentages, badges, and links into the same workspace', async t => {
  const calls = network(t)
  const { states, submit } = search()
  const pending = submit()
  const rows = Array.from({ length: 6 }, (_, index) => ({
    ...hit, id: `${selectedIncident.slice(0, -1)}${index}`, title: `Result ${index} <unsafe>`,
    // Deliberately increasing to catch accidental frontend sorting.
    similarity: hit.similarity + index * 0.01,
    internalNote: 'private-note-marker', events: 'private-event-marker', resolution: 'private-resolution-marker',
    embedding: 'vector-marker', sourceTextFingerprint: 'fingerprint-marker', model: 'provider-marker',
  }))
  calls[0].respond({ matches: rows })
  await pending
  const state = states.at(-1)
  assert.equal(state.matches.length, 5)
  assert.deepEqual(Object.keys(state.matches[0]).sort(), ['category', 'id', 'number', 'priority', 'similarity', 'status', 'title'])
  const html = render(state)
  assert.match(html, /INC-0042/)
  assert.match(html, /Result 0 &lt;unsafe&gt;/)
  assert.ok(html.indexOf('Result 0') < html.indexOf('Result 4'))
  assert.doesNotMatch(html, /Result 5|private-.*-marker|vector-marker|fingerprint-marker|provider-marker/)
  assert.match(html, /class="incident-badge">In progress/)
  assert.match(html, /class="incident-badge">P2/)
  assert.match(html, />Access</)
  assert.match(html, /86% similarity/)
  const [selected] = Array.from(html.matchAll(/<a href="([^"]+)">/g), match => match[1])
  assert.deepEqual(incidentLocation(selected), { workspaceId: workspace, incidentId: rows[0].id })
})

test('access, conflict, rate-limit and unexpected failures use safe messages and support a successful retry', async t => {
  const calls = network(t)
  const { states, submit } = search()
  for (const [index, [status, message]] of [
    [403, /no longer have access/], [404, /no longer available/], [409, /changed during the search/],
    [429, /Wait a moment before trying again/], [500, /Could not find similar incidents/],
  ].entries()) {
    const pending = submit()
    calls[index].respond({ error: 'raw error with provider metadata' }, status)
    await pending
    const html = render(states.at(-1))
    assert.match(html, message)
    assert.match(html, /role="alert"/)
    assert.match(html, /<button type="button">Try again/)
    assert.doesNotMatch(html, /raw error|provider metadata/)
  }
  const retry = submit()
  calls.at(-1).respond({ matches: [hit] })
  await retry
  assert.equal(states.at(-1).kind, 'results')
})

test('malformed links and scores fail safely and a current abort releases loading', async t => {
  const calls = network(t)
  const { states, submit } = search()
  for (const bad of [{ ...hit, id: '../../other' }, { ...hit, similarity: 400 }]) {
    const pending = submit()
    calls.at(-1).respond({ matches: [bad] })
    await pending
    assert.match(render(states.at(-1)), /Could not find similar incidents/)
    assert.doesNotMatch(render(states.at(-1)), /<a href=/)
  }
  const aborted = submit()
  calls.at(-1).reject(new DOMException('Request aborted', 'AbortError'))
  await aborted
  assert.equal(states.at(-1).kind, 'idle')
})

test('a current 401 hands off a sanitized error and an old session cannot expire a newer session', async t => {
  const calls = network(t)
  const sessions = createSessionState()
  const old = sessions.start()
  const obsolete = search(createRequestScope(() => true, old.signal), path)
  const first = obsolete.submit()
  const active = sessions.start()
  assert.equal(calls[0].options.signal.aborted, true)
  calls[0].respond({ error: 'old session secret' }, 401)
  await first
  assert.equal(active.signal.aborted, false)

  const current = search(createRequestScope(() => true, active.signal), path, error => {
    assert.equal(error.status, 401)
    assert.equal(error.message, 'Sign in to continue.')
    assert.equal(sessions.expire(active), true)
  })
  const second = current.submit()
  calls[1].respond({ error: 'new session secret' }, 401)
  await second
  assert.equal(active.signal.aborted, true)
  assert.equal(current.states.at(-1).kind, 'idle')
})

for (const [label, nextPath] of [
  ['incident', `/workspaces/${workspace}/incidents/${selectedIncident}`],
  ['workspace', `/workspaces/${otherWorkspace}/incidents/${selectedIncident}`],
]) {
  test(`a late response after the ${label} changes cannot overwrite the new results`, async t => {
    const calls = network(t)
    let activePath = path
    const scope = createRequestScope(() => activePath === path)
    const states = []
    const update = state => states.push(state)
    const first = findSimilarIncidents(scope, path, update, assert.fail)
    activePath = nextPath
    scope.deactivate()
    assert.equal(calls[0].options.signal.aborted, true)
    const second = findSimilarIncidents(createRequestScope(() => activePath === nextPath), nextPath, update, assert.fail)
    assert.equal(calls[1].url, `/api${nextPath}/ai/similar`)
    calls[1].respond({ matches: [hit] })
    await second
    calls[0].respond({ matches: [{ ...hit, title: 'Old private result' }] })
    await first
    assert.equal(states.filter(state => state.kind === 'results').length, 1)
    assert.doesNotMatch(render(states.at(-1)), /Old private result/)
  })
}
