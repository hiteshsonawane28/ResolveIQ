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

const root = fileURLToPath(new URL('..', import.meta.url))
const workspaces = ['aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb']
  .map((id, index) => ({ id, name: 'Test workspace ' + index, role: 'ADMIN', timeZone: 'UTC' }))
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
  const server = await createServer({ root, configFile: false, cacheDir: join(temp, 'cache'), logLevel: 'silent',
    server: { host: '127.0.0.1', port: 0, hmr: false },
    plugins: [{ name: 'mock-api', configureServer(vite) {
      vite.middlewares.use('/api', (req, res) => {
        const path = req.url.split('?')[0]
        const json = body => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(body)) }
        if (path === '/auth/me') return json({ user: { id: 'test-admin', displayName: 'Test Admin' } })
        if (path === '/health') return json({ service: 'resolveiq-api', status: 'ok' })
        if (path === '/workspaces') return json({ workspaces })
        if (path.endsWith('/incident-assignees')) return json({ assignees: [] })
        if (path.endsWith('/incidents')) return json({ incidents: [], nextCursor: null })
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
  assert.deepEqual(errors, [])
  await send('Browser.close')
  await exited
})

