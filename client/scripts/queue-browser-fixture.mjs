import assert from 'node:assert/strict'

export function queueFixture(workspaces) {
  const agentPath = '/workspaces/' + workspaces[2].id + '/incidents'
  const staff = { id: 'test-admin', displayName: 'Test Admin' }
  let incident = { id: 'cccccccc-cccc-cccc-cccc-cccccccccccd', number: 'INC-0026', title: 'Agent queue fixture',
    description: 'Synthetic incident', priority: 'P1', category: 'NETWORK', status: 'IN_PROGRESS',
    assigneeId: null, resolution: null, version: 1 }
  const detail = agentPath + '/' + incident.id
  const lists = [], patches = []
  let hold
  return {
    lists, patches,
    holdNextList() {
      hold = {}
      return hold
    },
    handle(req, res, path, json) {
      if (path.endsWith('/incident-assignees')) json({ assignees: [staff] })
      else if (path.endsWith('/incidents')) {
        const params = new URLSearchParams(req.url.split('?')[1])
        lists.push({ path, params: Object.fromEntries(params) })
        const queue = params.get('queue')
        const member = queue === 'my-active' ? incident.assigneeId === staff.id : incident.assigneeId === null
        const visible = !queue || (member && incident.status === 'IN_PROGRESS')
        const adminList = path === '/workspaces/' + workspaces[0].id + '/incidents'
        const rows = path === agentPath && visible ? [incident] : []
        if (adminList && !queue) rows.push({ ...incident, title: 'Admin workspace fixture' })
        const result = params.has('before') ? { incidents: [], nextCursor: null }
          : { incidents: rows, nextCursor: rows.length && !queue ? '26' : null }
        if (hold) {
          hold.reply = (status = 200) => { res.statusCode = status; json(status < 400 ? result : { error: 'Private fixture diagnostic' }) }
          hold = undefined
        } else json(result)
      } else if (path === detail && req.method === 'PATCH') {
        let body = ''
        req.on('data', chunk => { body += chunk })
        req.on('end', () => {
          const patch = JSON.parse(body)
          patches.push(patch)
          incident = { ...incident, ...patch, version: incident.version + 1 }
          json({ incident })
        })
      } else if (path === detail) json({ incident })
      else if (path === detail + '/comments') json({ comments: [{
        id: 'test-internal-note', visibility: 'INTERNAL', body: 'Synthetic internal note', createdAt: '2026-12-01T00:00:00Z',
      }], nextCursor: 'test-comment-cursor' })
      else if (path === detail + '/events') json({ events: [{
        id: 'test-event', type: 'CREATED', details: {}, createdAt: '2026-12-01T00:00:00Z',
      }], nextCursor: 'test-event-cursor' })
      else if (path === detail + '/ai/recommendations') json({ recommendations: [], availability: 'disabled', nextCursor: null })
      else return false
      return true
    },
  }
}

export async function verifyAgentQueue({ queues, evaluate, waitFor, key, until, switchWorkspace }) {
  const queue = 'document.querySelector("select[name=queue]")'
  const row = 'document.querySelector(".incident-list a")'
  const desk = 'document.querySelector(".incident-desk")'
  const empty = desk + '.textContent.includes("No incidents match this view.")'
  const filter = label => 'Array.from(document.querySelectorAll(".incident-filters label")).find(l => l.firstChild.textContent === ' +
    JSON.stringify(label) + ')?.querySelector("select")'
  async function select(control, value) {
    await evaluate('(()=>{const el=' + control + ';el.value=' + JSON.stringify(value) +
      ';el.dispatchEvent(new Event("change",{bubbles:true}))})()')
  }
  const button = label => 'Array.from(document.querySelectorAll(".incident-desk button")).find(b => b.textContent === ' +
    JSON.stringify(label) + ')'
  async function open() {
    await waitFor('!!' + row)
    await evaluate(row + '.click()')
    await waitFor('!!document.querySelector("form select[name=status]")')
  }
  async function save() {
    const count = queues.patches.length
    await evaluate(button('Save changes') + '.click()')
    await until(() => queues.patches.length === count + 1, 'Expected incident edit')
    await waitFor('!document.querySelector(".incident-desk form fieldset").disabled')
    await evaluate(desk + '.querySelector("a").click()')
  }
  await waitFor('!!' + row)
  assert.equal(await evaluate(queue + '.value'), '')
  await select(filter('Priority'), 'P1')
  await select(filter('Category'), 'NETWORK')
  await select(filter('Status'), 'IN_PROGRESS')
  await select(filter('Assignee'), 'test-admin')
  await waitFor('!!' + button('Load older incidents'))
  const oldPage = queues.holdNextList()
  await evaluate(button('Load older incidents') + '.click()')
  await until(() => oldPage.reply, 'Expected paginated list')
  assert.equal(queues.lists.at(-1).params.before, '26')
  const loading = queues.holdNextList()
  await evaluate(queue + '.focus()')
  await key('ArrowDown', 40)
  await until(() => loading.reply, 'Expected keyboard selection to request the queue')
  assert.deepEqual(queues.lists.at(-1).params, { queue: 'unassigned-active', priority: 'P1', category: 'NETWORK' })
  assert.ok(await evaluate(desk + '.textContent.includes("Loading incidents") && !' + row))
  assert.ok(await evaluate('!(' + filter('Status') + ') && !(' + filter('Assignee') + ')'))
  await select(queue, 'my-active')
  await waitFor(empty)
  oldPage.reply()
  loading.reply(401)
  const failure = queues.holdNextList()
  await select(queue, 'unassigned-active')
  await until(() => failure.reply, 'Expected unassigned request')
  failure.reply(503)
  await waitFor('!!' + button('Retry'))
  await evaluate(button('Retry') + '.click()')
  await open()
  await select('document.querySelector("select[name=assigneeId]")', 'test-admin')
  await save()
  await waitFor(empty)
  assert.equal(await evaluate(queue + '.value'), 'unassigned-active')
  assert.equal(queues.patches.at(-1).assigneeId, 'test-admin')
  await select(queue, 'my-active')
  await open()
  await select('document.querySelector("select[name=status]")', 'RESOLVED')
  await evaluate('document.querySelector("textarea[name=resolution]").value="Service restored"')
  await save()
  await waitFor(empty)
  assert.equal(queues.patches.at(-1).resolution, 'Service restored')
  await select(queue, '')
  await open()
  await select('document.querySelector("select[name=status]")', 'IN_PROGRESS')
  await evaluate('document.querySelector("textarea[name=reason]").value="Issue recurred"')
  await save()
  await waitFor('!!' + row)
  await select(queue, 'my-active')
  await waitFor('!!' + row)
  assert.equal(queues.patches.at(-1).reason, 'Issue recurred')
  const obsolete = queues.holdNextList()
  await select(queue, '')
  await until(() => obsolete.reply, 'Expected outgoing workspace request')
  await switchWorkspace(0)
  await waitFor(row + '?.textContent.includes("Admin workspace fixture")')
  obsolete.reply()
  assert.equal(await evaluate(queue + '.value'), '')
  assert.ok(!(await evaluate(desk + '.textContent')).includes('Agent queue fixture'))
}

export async function verifyListFailures(t, { queues, evaluate, waitFor, until, switchWorkspace }) {
  const rows = 'document.querySelectorAll(".incident-list a")'
  const button = label => 'Array.from(document.querySelectorAll(".incident-desk button")).find(b => b.textContent === ' +
    JSON.stringify(label) + ')'
  const older = button('Load older incidents')
  const alert = 'document.querySelector(".incident-desk [role=alert]")'
  const adminRow = rows + '[0]?.textContent.includes("Admin workspace fixture")'

  async function startPage() {
    await waitFor(adminRow + ' && !!' + older)
    const page = queues.holdNextList()
    await evaluate(older + '.click()')
    await until(() => page.reply, 'Expected a pending page request')
    assert.equal(queues.lists.at(-1).params.before, '26')
    assert.ok(await evaluate(adminRow + ' && ' + older + '.disabled'))
    return page
  }

  async function retry() {
    await evaluate(button('Retry') + '.click()')
    await waitFor(adminRow + ' && !!' + older + ' && !' + alert)
  }

  for (const status of [404, 403]) {
    await t.test('current pagination ' + status + ' removes the rows and cursor', async () => {
      const page = await startPage()
      page.reply(status)
      await waitFor(alert + '?.textContent.includes("Access to this incident list is unavailable.")')
      assert.equal(await evaluate(rows + '.length'), 0)
      assert.ok(await evaluate('!(' + older + ')'))
      assert.ok(!(await evaluate(alert + '.textContent')).includes('Private fixture diagnostic'))
      await retry()
      assert.equal(queues.lists.at(-1).params.before, undefined)
    })

    await t.test('obsolete pagination ' + status + ' leaves the newer workspace visible', async () => {
      // Deliver this page despite cancellation; wait for its error body to be consumed.
      await evaluate(`(() => {
        const original = window.fetch
        window.oldPageRead = false
        window.fetch = async (url, options) => {
          if (!String(url).includes('before=')) return original(url, options)
          window.fetch = original
          const response = await original(url, { ...options, signal: undefined })
          const read = response.json.bind(response)
          response.json = async () => {
            const body = await read()
            window.oldPageRead = true
            return body
          }
          return response
        }
      })()`)
      const page = await startPage()
      await switchWorkspace(2)
      const agentRow = rows + '[0]?.textContent.includes("Agent queue fixture")'
      await waitFor(agentRow)
      page.reply(status)
      await waitFor('window.oldPageRead')
      await evaluate('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))')
      assert.ok(await evaluate(agentRow + ' && !!' + older + ' && !' + alert))
      await switchWorkspace(0)
    })
  }
  for (const failure of ['HTTP 500', 'network failure']) {
    await t.test('pagination ' + failure + ' retains rows and permits retry', async () => {
      if (failure === 'HTTP 500') {
        const page = await startPage()
        page.reply(500)
      } else {
        await waitFor(adminRow + ' && !!' + older)
        await evaluate(`(() => {
          const original = window.fetch
          window.fetch = (url, options) => {
            if (!String(url).includes('before=')) return original(url, options)
            window.fetch = original
            return Promise.reject(new TypeError('Private fixture diagnostic'))
          }
        })()`)
        await evaluate(older + '.click()')
      }
      await waitFor(alert + '?.textContent.includes("Could not load incidents. Try again.")')
      assert.ok(await evaluate(adminRow + ' && !' + older + '.disabled'))
      assert.ok(!(await evaluate(alert + '.textContent')).includes('Private fixture diagnostic'))
      const retried = queues.holdNextList()
      await evaluate(button('Retry') + '.click()')
      await until(() => retried.reply, 'Expected pagination retry')
      const cursor = queues.lists.at(-1).params.before
      const retained = await evaluate(adminRow)
      retried.reply()
      assert.equal(cursor, '26')
      assert.ok(retained)
      await waitFor(adminRow + ' && !(' + older + ') && !' + alert)
      await switchWorkspace(2)
      await switchWorkspace(0)
    })
  }
}
