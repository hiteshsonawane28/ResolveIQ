import assert from 'node:assert/strict'

export async function verifyIncidentDetailDenials(t, { evaluate, waitFor, switchWorkspace, reload }) {
  const desk = 'document.querySelector(".incident-desk")'
  const button = label => `Array.from(${desk}.querySelectorAll("button")).find(b => b.textContent === ${JSON.stringify(label)})`
  const alert = `${desk}.querySelector("[role=alert]")`
  const details = `${desk}.querySelector(".incident-activity")`
  const note = `${desk}.textContent.includes("Synthetic internal note")`

  async function open() {
    const row = `${desk}.querySelector(".incident-list a")`
    await waitFor(`!!${row}`)
    await evaluate(`${row}.click()`)
    await waitFor(`${note} && !!${button('Older messages')} && !!${button('Older activity')} && !!${button('Save changes')}`)
  }

  async function back() {
    await evaluate(`${desk}.querySelector("a").click()`)
    await waitFor(`!!${desk}.querySelector(".incident-list a")`)
  }

  // Hold exactly one response and ignore its AbortSignal deliberately. A stale case
  // can then verify request identity even when the transport delivers after abort.
  async function hold(match) {
    await evaluate(`(() => {
      const original = window.fetch
      window.finishDetail = null
      window.fetch = (url, options) => {
        if (!(${match})) return original(url, options)
        window.fetch = original
        return new Promise((resolve, reject) => {
          window.finishDetail = status => {
            window.finishDetail = null
            if (status === 0) return reject(new TypeError('Synthetic network error'))
            if (status === 200) return resolve(Response.json({comments: [], nextCursor: null}))
            resolve(Response.json({error: 'Synthetic private diagnostic'}, {status}))
          }
        })
      }
    })()`)
  }

  async function page() {
    await hold('String(url).includes("/comments?before=test-comment-cursor")')
    await evaluate(`${button('Older messages')}.click()`)
    await waitFor('!!window.finishDetail')
  }

  async function finish(status) {
    await evaluate(`window.finishDetail(${status})`)
    await evaluate('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))')
  }

  await switchWorkspace(2)
  for (const status of [403, 404]) {
    await t.test(`incident detail ${status} clears private activity, cursors and controls`, async () => {
      await open()
      await page()
      assert.ok(await evaluate(note))
      await finish(status)
      await waitFor(`${alert}?.textContent.includes("Access to this incident is unavailable.")`)
      assert.ok(await evaluate(`!${details} && !${note} && !${desk}.querySelector(".incident-number") &&
        !${button('Save changes')} && !${button('Older messages')} && !${button('Older activity')} &&
        !${alert}.textContent.includes("Synthetic private diagnostic")`))
      await back()
    })

    await t.test(`obsolete incident detail ${status} cannot erase a newer visit`, async () => {
      await open()
      await page()
      await back()
      await open()
      await finish(status)
      assert.ok(await evaluate(`${note} && !!${button('Save changes')} && !${alert}`))
      await back()
    })
  }

  for (const status of [500, 0]) {
    await t.test(`incident detail ${status || 'network error'} keeps activity and allows pagination retry`, async () => {
      await open()
      await page()
      await finish(status)
      await waitFor(`!!${alert} && !${button('Older messages')}.disabled`)
      assert.ok(await evaluate(note))
      await page()
      await finish(200)
      await waitFor(`!${alert} && !${button('Older messages')} && ${note}`)
      await back()
    })
  }

  await t.test('incident detail 409 preserves conflict recovery', async () => {
    await open()
    await hold('options?.method === "PATCH" && String(url).includes("/incidents/")')
    await evaluate(`${button('Save changes')}.click()`)
    await waitFor('!!window.finishDetail')
    await finish(409)
    await waitFor(`!!${button('Reload incident')} && ${button('Save changes')}.matches(":disabled") && ${note}`)
    await evaluate(`${button('Reload incident')}.click()`)
    await waitFor(`!${alert} && !${button('Save changes')}.matches(":disabled") && ${note}`)
    await back()
  })
  await t.test('incident detail 401 still expires the active session', async () => {
    await open()
    await page()
    await finish(401)
    await waitFor(`!!document.querySelector(".sign-in") && !${desk}`)
  })
  await reload()
  await waitFor(`!!${desk}`)
  await switchWorkspace(0)
}
