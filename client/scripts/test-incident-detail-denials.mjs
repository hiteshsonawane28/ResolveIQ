import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { compileFunction } from 'node:vm'
import { buildSync } from 'esbuild'
import * as React from 'react'

const { outputFiles: [bundle] } = buildSync({
  entryPoints: [fileURLToPath(new URL('../src/incidents/IncidentDetail.tsx', import.meta.url))],
  bundle: true, write: false, platform: 'node', packages: 'external', format: 'cjs',
})
const load = compileFunction(bundle.text, ['require', 'module', 'exports'])
const require = createRequire(import.meta.url)
const settled = () => new Promise(resolve => setImmediate(resolve))
const incident = { id: 'fixture', title: 'Loaded incident', description: 'Loaded description',
  number: 'INC-0001', status: 'OPEN', priority: 'P2', category: 'OTHER', version: 1 }

// Drive the real component handlers and inspect their JSX after state updates.
// Browser focus, event dispatch, and React effect scheduling are covered by the Chrome fixture.
function detail(t, path, activeRoute, role = 'AGENT') {
  const cells = [], cleanup = [], effects = [], expirations = [], pending = []
  let first = true, index = 0
  const hooks = {
    ...React,
    useId: () => 'resolution-help',
    useMemo: make => {
      const slot = index++
      if (first) cells[slot] = make()
      return cells[slot]
    },
    useState: initial => {
      const slot = index++
      if (first) cells[slot] = initial
      return [cells[slot], value => {
        cells[slot] = typeof value === 'function' ? value(cells[slot]) : value
      }]
    },
    useEffect: effect => { if (first) effects.push(effect) },
    useLayoutEffect: effect => { if (first) effects.push(effect) },
  }
  const module = { exports: {} }
  load(name => name === 'react' ? hooks : require(name), module, module.exports)
  const session = { generation: 1, signal: new AbortController().signal }
  const route = { hash: path.replace('/workspaces/', '#workspace/') }
  const fetch = (url, options) => new Promise((resolve, reject) => pending.push({
    url, options, reply: (data, status = 200) => resolve(Response.json(data, { status })), reject,
  }))
  function paint() {
    index = 0
    const tree = module.exports.IncidentDetail({ path, back: '#list', role,
      assignees: [], route, session, onSessionExpired: (...args) => expirations.push(args) })
    first = false
    const nodes = []
    function visit(node) {
      if (Array.isArray(node)) node.forEach(visit)
      else if (React.isValidElement(node)) {
        nodes.push(node)
        visit(node.props.children)
      } else if (typeof node === 'string') nodes.push(node)
    }
    visit(tree)
    return {
      text: nodes.filter(value => typeof value === 'string').join(' '),
      button: label => nodes.find(node => node.type === 'button' && node.props.children === label),
      form: nodes.find(node => node.type === 'form'),
    }
  }
  async function open() {
    t.mock.method(globalThis, 'fetch', fetch)
    activeRoute.hash = route.hash
    paint()
    for (const effect of effects) cleanup.push(effect())
    replyToLoad()
    await settled()
    assert.match(paint().text, role === 'REPORTER'
      ? /Loaded incident.*No messages yet.*Incident created/
      : /Loaded incident.*Internal note body.*Incident created/)
  }
  function replyToLoad() {
    const [record, comments, events] = pending.slice(-3)
    record.reply({ incident })
    comments.reply({ comments: role === 'REPORTER' ? [] : [{ id: 'private', body: 'Internal note body', visibility: 'INTERNAL',
      createdAt: '2026-12-01T00:00:00Z' }], nextCursor: 'older-comments' })
    events.reply({ events: [{ id: 'created', type: 'CREATED', details: {} }], nextCursor: 'older-events' })
  }
  function older() {
    paint().button('Older messages').props.onClick()
    const request = pending.at(-1)
    assert.ok(request.url.endsWith('/comments?before=older-comments'))
    return request
  }
  return { open, paint, older, expirations, session, pending, replyToLoad,
    close: () => cleanup.reverse().forEach(fn => fn?.()) }
}

const location = t => {
  const active = { hash: '' }
  const previous = globalThis.window
  globalThis.window = { location: active, addEventListener() {}, removeEventListener() {} }
  t.after(() => { if (previous === undefined) delete globalThis.window; else globalThis.window = previous })
  return active
}

test('a reporter can refresh status and public history, and loses the view after workspace denial', async t => {
  const path = '/workspaces/workspace-a/incidents/fixture'
  const view = detail(t, path, location(t), 'REPORTER')
  try {
    await view.open()
    const refresh = () => view.paint().button('Refresh incident').props.onClick()
    refresh()
    assert.match(view.paint().text, /Refreshing incident/)
    assert.equal(view.paint().button('Refresh incident').props.disabled, true)
    const [record, comments, events] = view.pending.slice(-3)
    assert.deepEqual([record.url, comments.url, events.url], [
      '/api/workspaces/workspace-a/incidents/fixture',
      '/api/workspaces/workspace-a/incidents/fixture/comments',
      '/api/workspaces/workspace-a/incidents/fixture/events',
    ])
    record.reply({ incident: { ...incident, status: 'RESOLVED', resolution: 'Restored access', version: 3 } })
    comments.reply({ comments: [], nextCursor: null })
    events.reply({ events: [{ id: 'resolved', type: 'STATUS_CHANGED',
      details: { from: 'IN_PROGRESS', to: 'RESOLVED' } }], nextCursor: null })
    await settled()
    assert.match(view.paint().text, /Resolved.*Incident refreshed.*Restored access.*Status changed/)
    assert.doesNotMatch(view.paint().text, /Manage incident|Internal note body/)

    refresh()
    const [denied, oldComments, oldEvents] = view.pending.slice(-3)
    denied.reply({ error: 'Private diagnostic' }, 404)
    await settled()
    oldComments.reply({ comments: [{ id: 'late', body: 'Late private response' }], nextCursor: null })
    oldEvents.reply({ events: [{ id: 'late', type: 'LATE_EVENT', details: {} }], nextCursor: null })
    await settled()
    assert.match(view.paint().text, /Access to this incident is unavailable/)
    assert.doesNotMatch(view.paint().text, /Loaded incident|Restored access|Status changed|Late private response|Private diagnostic/)
    assert.equal(view.paint().button('Refresh incident'), undefined)
  } finally {
    view.close()
  }
})

for (const status of [403, 404]) {
  test(`current ${status} clears incident content, internal notes, history and privileged controls`, async t => {
    const view = detail(t, '#first', location(t))
    await view.open()
    view.older().reply({ error: 'Private diagnostic' }, status)
    await settled()
    const denied = view.paint()
    assert.match(denied.text, /Access to this incident is unavailable/)
    assert.doesNotMatch(denied.text, /Loaded incident|Loaded description|Internal note body|Incident created|Manage incident|Private diagnostic/)
    for (const label of ['Save changes', 'Post message', 'Older messages', 'Older activity']) {
      assert.equal(denied.button(label), undefined)
    }
    assert.ok(denied.button('Reload incident'))
  })

  test(`obsolete ${status} cannot erase a newer incident`, async t => {
    const active = location(t)
    const previous = detail(t, '#first', active)
    await previous.open()
    const request = previous.older()
    previous.close()
    const current = detail(t, '#second', active)
    await current.open()
    assert.equal(request.options.signal.aborted, true)
    request.reply({ error: 'Obsolete denial' }, status)
    await settled()
    assert.match(current.paint().text, /Loaded incident.*Internal note body/)
    assert.doesNotMatch(previous.paint().text, /Access to this incident is unavailable/)
  })
}

test('current 401 hands off the same session for expiration', async t => {
  const view = detail(t, '#first', location(t))
  await view.open()
  view.older().reply({}, 401)
  await settled()
  assert.equal(view.expirations.length, 1)
  assert.equal(view.expirations[0][0], view.session)
  assert.equal(view.expirations[0][1].status, 401)
})

test('current 409 retains detail and activity until conflict reload succeeds', async t => {
  const view = detail(t, '#first', location(t))
  await view.open()
  const FakeFormData = class extends FormData {
    constructor() {
      super()
      this.set('title', 'Draft title')
    }
  }
  t.mock.method(globalThis, 'FormData', FakeFormData)
  view.paint().form.props.onSubmit({ preventDefault() {}, currentTarget: {} })
  const save = view.pending.at(-1)
  assert.equal(save.options.method, 'PATCH')
  assert.equal(JSON.parse(save.options.body).version, 1)
  save.reply({ error: 'Conflict fixture' }, 409)
  await settled()
  const conflict = view.paint()
  assert.match(conflict.text, /Conflict fixture.*Loaded incident.*Internal note body/)
  assert.equal(conflict.form.props.children[1].props.disabled, true)
  conflict.button('Reload incident').props.onClick()
  view.replyToLoad()
  await settled()
  assert.doesNotMatch(view.paint().text, /Conflict fixture/)
  assert.equal(view.paint().form.props.children[1].props.disabled, false)
})

for (const status of [500, 0]) {
  test(`${status || 'network failure'} preserves detail and permits activity retry`, async t => {
    const view = detail(t, '#first', location(t))
    await view.open()
    const request = view.older()
    if (status) request.reply({ error: 'Temporary failure' }, status)
    else request.reject(new TypeError('Temporary failure'))
    await settled()
    assert.match(view.paint().text, /Temporary failure.*Loaded incident.*Internal note body/)
    assert.equal(view.paint().button('Older messages').props.disabled, false)
    view.older().reply({ comments: [], nextCursor: null })
    await settled()
    assert.doesNotMatch(view.paint().text, /Temporary failure/)
    assert.match(view.paint().text, /Internal note body/)
    assert.equal(view.paint().button('Older messages'), undefined)
  })
}
