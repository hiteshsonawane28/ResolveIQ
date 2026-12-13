import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'
import { queueFixture, verifyAgentQueue, verifyListFailures } from './queue-browser-fixture.mjs'
import { verifyIncidentDetailDenials } from './incident-detail-browser-fixture.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const workspaces = ['aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb']
  .concat('dddddddd-dddd-dddd-dddd-dddddddddddd', 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee')
  .map((id, index) => ({ id, name: 'Test workspace ' + index, role: ['ADMIN', 'ADMIN', 'AGENT', 'REPORTER'][index], timeZone: 'UTC' }))
const job = { id: 'cccccccc-cccc-cccc-cccc-cccccccccccc', state: 'OPEN', scanned: 0, scanComplete: false,
  canContinue: false, running: false, retryWaiting: 0, counts: {}, failures: [] }

async function until(read, message) {
  for (let attempt = 0; attempt < 150; attempt++) {
    const value = await read()
    if (value) return value
    await delay(40)
  }
  assert.fail(message)
}

// Uses installed Chrome; CHROME_PATH can select another local Chrome installation.
test('keyboard focus across backfill starts, errors and workspace switches, and the local favicon', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'resolveiq-focus-'))
  let chrome, exited, socket
  let replyToStart
  let finishLogout
  const overviewCalls = []
  const queues = queueFixture(workspaces)
  const server = await createServer({ root, configFile: false, cacheDir: join(temp, 'cache'), logLevel: 'silent',
    server: { host: '127.0.0.1', port: 0, hmr: false },
    plugins: [{ name: 'mock-api', configureServer(vite) {
      vite.middlewares.use('/api', (req, res) => {
        const path = req.url.split('?')[0]
        const json = body => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(body)) }
        if (path === '/auth/me') return json({ user: { id: 'test-admin', displayName: 'Test Admin' } })
        if (path === '/health') return json({ service: 'resolveiq-api', status: 'ok' })
        if (path === '/workspaces') return json({ workspaces })
        if (req.method === 'POST' && path === '/auth/logout') {
          finishLogout = () => { res.statusCode = 204; res.end() }
          return
        }
        if (req.method === 'GET' && path.endsWith('/analytics/summary')) {
          overviewCalls.push({ path, reply(status, body) { res.statusCode = status; json(body) } })
          return
        }
        if (queues.handle(req, res, path, json)) return
        if (path.endsWith('/embedding-backfills/recovery')) return json({ job: null })
        if (req.method === 'POST' && path.endsWith('/embedding-backfills')) {
          replyToStart = status => { replyToStart = undefined; res.statusCode = status; json(status === 200 ? { job } : {}) }
          return
        }
        res.statusCode = 404
        json({})
      })
    } }],
  })
  t.after(async () => {
    socket?.close()
    if (chrome?.exitCode === null) chrome.kill()
    await exited?.catch(() => {})
    server.httpServer?.closeAllConnections()
    await server.close()
    await rm(temp, { recursive: true, force: true, maxRetries: 5 })
  })
  await server.listen()
  chrome = spawn(process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe', [
    '--headless=new', '--no-first-run', '--disable-background-networking', '--remote-debugging-port=0',
    '--remote-debugging-address=127.0.0.1', '--user-data-dir=' + join(temp, 'profile'), 'about:blank',
  ], { windowsHide: true, stdio: 'ignore' })
  exited = once(chrome, 'exit')
  // Handle a missing executable while waiting for the debugging endpoint.
  exited.catch(() => {})
  const port = await until(async () => {
    try { return (await readFile(join(temp, 'profile', 'DevToolsActivePort'), 'utf8')).split('\n')[0] }
    catch (error) { if (error.code !== 'ENOENT') throw error }
  }, 'Chrome did not start. Set CHROME_PATH to an installed Chrome executable.')
  const tabs = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json()
  socket = new WebSocket(tabs.find(tab => tab.type === 'page').webSocketDebuggerUrl)
  await once(socket, 'open')
  const errors = [], pending = new Map()
  let sequence = 0
  socket.onmessage = ({ data }) => {
    const event = JSON.parse(data)
    if (event.method === 'Runtime.exceptionThrown' ||
        (event.method === 'Runtime.consoleAPICalled' && ['error', 'warning'].includes(event.params.type))) errors.push(event.method)
    if (event.id) { pending.get(event.id)(event); pending.delete(event.id) }
  }
  async function send(method, params = {}) {
    const id = ++sequence
    const reply = new Promise(resolve => pending.set(id, resolve))
    socket.send(JSON.stringify({ id, method, params }))
    const event = await reply
    assert.equal(event.error, undefined)
    return event.result
  }
  async function evaluate(expression) {
    const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    assert.equal(result.exceptionDetails, undefined)
    return result.result.value
  }
  async function key(key, code) {
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key, code: key, windowsVirtualKeyCode: code,
      ...(key === 'Enter' && { text: '\r' }) })
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key, code: key, windowsVirtualKeyCode: code })
  }
  const waitFor = condition => until(() => evaluate(condition), condition)
  const statusFocused = 'document.activeElement.matches(".backfill-status[role=status]")'
  async function begin() {
    await key('Enter', 13)
    await until(() => replyToStart, 'Start request was not submitted')
    await waitFor(statusFocused + ' && document.activeElement.textContent.includes("Updating")')
  }

  await send('Runtime.enable')
  await send('Page.navigate', { url: 'http://127.0.0.1:' + server.httpServer.address().port })
  await waitFor('!!document.querySelector(".embedding-backfill summary")')
  await until(async () => {
    await key('Tab', 9)
    return evaluate('document.activeElement.matches(".embedding-backfill summary")')
  }, 'Disclosure unreachable with Tab')
  await key('Enter', 13)
  await waitFor('document.querySelector(".backfill-body button:not(:disabled)")?.textContent === "Start new sweep"')
  await key('Tab', 9)
  await begin()
  replyToStart(503)
  await waitFor('!!document.querySelector(".backfill-body [role=alert]")')
  assert.ok(await evaluate(statusFocused))
  await key('Tab', 9)
  await begin()
  replyToStart(200)
  await waitFor(statusFocused + ' && document.activeElement.textContent.startsWith("Open")')
  await key('Tab', 9)
  assert.equal(await evaluate('document.activeElement.textContent'), 'Refresh status')

  const selector = 'document.querySelector("label > select:not([name])")'
  async function switchWorkspace(index) {
    await evaluate('(()=>{const s=' + selector + ';s.focus();s.selectedIndex=' + index +
      ';s.dispatchEvent(new Event("change",{bubbles:true}))})()')
    await waitFor('location.hash.includes("' + workspaces[index].id + '") && !document.querySelector(".backfill-body")')
  }
  await switchWorkspace(1)
  await evaluate('document.querySelector(".embedding-backfill summary").focus()')
  await key('Enter', 13)
  await waitFor('document.querySelector(".backfill-body button:not(:disabled)")?.textContent === "Start new sweep"')
  await key('Tab', 9)
  await begin()
  await switchWorkspace(0)
  replyToStart(200)
  await evaluate('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))')
  assert.ok(await evaluate('document.activeElement === ' + selector))

  const icon = await evaluate(`(async () => {
    const url = document.querySelector('link[rel=icon]').href
    const response = await fetch(url)
    const image = new Image()
    image.src = url
    await image.decode()
    return [new URL(url).pathname, response.status, image.naturalWidth, image.naturalHeight]
  })()`)
  assert.deepEqual(icon, ['/favicon.ico', 200, 32, 32])
  await t.test('Agent queue selection, pagination, retry and ownership lifecycle', async () => {
    await switchWorkspace(2)
    await verifyAgentQueue({ queues, evaluate, waitFor, key, until, switchWorkspace })
  })
  await verifyListFailures(t, { queues, evaluate, waitFor, until, switchWorkspace })
  await verifyIncidentDetailDenials(t, { evaluate, waitFor, switchWorkspace, reload: () => send('Page.reload') })
  await t.test('workspace overview keyboard, metrics, retry, refresh, access and session cleanup', async () => {
    const panel = 'document.querySelector(".workspace-overview")'
    const toggle = panel + '.querySelector("h3 button")'
    const action = panel + '.querySelector("button[aria-disabled]")'
    const status = panel + '.querySelector("[role=status]").textContent'
    const empty = { activeIncidents: 0, activeP1Incidents: 0,
      incidentsByStatus: { OPEN: 0, ACKNOWLEDGED: 0, IN_PROGRESS: 0, RESOLVED: 0, CLOSED: 0 },
      activeIncidentsByPriority: { P1: 0, P2: 0, P3: 0, P4: 0 } }
    const full = { activeIncidents: 6, activeP1Incidents: 1,
      incidentsByStatus: { OPEN: 2, ACKNOWLEDGED: 1, IN_PROGRESS: 3, RESOLVED: 0, CLOSED: 5 },
      activeIncidentsByPriority: { P1: 1, P2: 3, P3: 0, P4: 2 } }
    const call = index => until(() => overviewCalls[index], 'Expected overview request ' + index)
    async function respond(index, status, body) {
      const request = await call(index)
      request.reply(status, body)
    }
    await until(async () => {
      await key('Tab', 9)
      return evaluate('document.activeElement === ' + toggle)
    }, 'Dashboard disclosure unreachable by Tab')
    assert.equal(overviewCalls.length, 0)
    await key('Enter', 13)
    await waitFor(status + '.includes("Loading")')
    assert.ok(await evaluate('document.activeElement === ' + toggle))
    const first = await call(0)
    assert.equal(first.path, '/workspaces/' + workspaces[0].id + '/analytics/summary')
    await evaluate('document.querySelector("select[name=queue]").value = "my-active"; document.querySelector("select[name=queue]").dispatchEvent(new Event("change",{bubbles:true}))')
    first.reply(200, full)
    await waitFor(status + '.includes("last successful refresh")')
    const cells = selector => evaluate('Array.from(' + panel + '.querySelectorAll("' + selector + '"), e => e.textContent)')
    assert.deepEqual(await cells('dt,dd'), ['Active incidents','6','Active P1 incidents','1'])
    assert.deepEqual(await cells('caption'), ['Incidents by status','Active incidents by priority'])
    assert.deepEqual(await cells('tbody tr'), ['Open2','Acknowledged1','In progress3','Resolved0','Closed5','P11','P23','P30','P42'])
    await key('Tab', 9)
    assert.ok(await evaluate('document.activeElement === ' + action))
    await key('Enter', 13)
    await key('Enter', 13)
    await respond(1, 503, { error: 'private-marker' })
    await waitFor(action + '.textContent.includes("Retry")')
    assert.ok(await evaluate('document.activeElement === ' + action))
    assert.ok(!(await evaluate(panel + '.textContent')).includes('private-marker'))
    await key('Enter', 13)
    await respond(2, 200, empty)
    await waitFor(panel + '.textContent.includes("No incidents in this workspace")')
    assert.deepEqual(await cells('dd,td'), Array(11).fill('0'))
    assert.equal(overviewCalls.length, 3)
    await key('Enter', 13)
    const obsolete = await call(3)
    await switchWorkspace(2)
    await waitFor(toggle + '.getAttribute("aria-expanded") === "false"')
    assert.deepEqual(await cells('td,dd'), [])
    await evaluate(toggle + '.click()')
    const agent = await call(4)
    assert.equal(agent.path, '/workspaces/' + workspaces[2].id + '/analytics/summary')
    obsolete.reply(401, {})
    agent.reply(403, {})
    await waitFor(status + '.includes("do not have access")')
    await switchWorkspace(3)
    await waitFor('!' + panel)
    assert.ok(await evaluate('!document.querySelector("select[name=queue]") && document.querySelector(".incident-desk h2").textContent === "My incidents"'))
    assert.equal(overviewCalls.length, 5)
    await switchWorkspace(0)
    await evaluate(toggle + '.click()')
    await respond(5, 200, full)
    await waitFor(panel + '.querySelector("td") !== null')
    assert.deepEqual(await cells('dd'), ['6', '1'])
    assert.ok(await evaluate(panel + '.querySelector("time") !== null'))
    assert.ok(await evaluate('document.querySelector(".incident-list").textContent.includes("Admin workspace fixture")'))
    const pendingPage = queues.holdNextList()
    await evaluate('Array.from(document.querySelectorAll(".incident-desk button")).find(b => b.textContent === "Load older incidents").click()')
    await until(() => pendingPage.reply, 'Expected a pending incident page during logout')
    await evaluate('Array.from(document.querySelectorAll("button")).find(b => /sign out|log out/i.test(b.textContent)).click()')
    await until(() => finishLogout, 'Logout request did not reach the mock')
    await waitFor('!' + panel)
    assert.ok(await evaluate('!document.querySelector(".incident-desk") && !document.querySelector(".sign-in")'))
    pendingPage.reply()
    finishLogout()
    await waitFor('!' + panel + ' && !!document.querySelector(".sign-in")')
  })
  await t.test('a current expired queue session clears the desk', async () => {
    await send('Page.reload')
    await waitFor('!!document.querySelector(".incident-list a")')
    const expired = queues.holdNextList()
    await evaluate('document.querySelector("select[name=queue]").value = "my-active"; document.querySelector("select[name=queue]").dispatchEvent(new Event("change",{bubbles:true}))')
    await until(() => expired.reply, 'Expected current queue request')
    expired.reply(401)
    await waitFor('!!document.querySelector(".sign-in") && !document.querySelector(".incident-desk")')
  })
  assert.deepEqual(errors, [])
  await send('Browser.close')
  await exited
})

