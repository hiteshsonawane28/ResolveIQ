import assert from 'node:assert/strict'
import { once } from 'node:events'
import test from 'node:test'
import express from 'express'
import { triageRoutes } from '../src/ai/triage-routes.ts'
import { approvalOptions, approvedSummary } from '../src/ai/triage-approval.ts'
import { createMockProvider } from '../src/ai/mock-provider.ts'

const organizationId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const actor = { organizationId, userId: 'admin', role: 'ADMIN' }
const incident = { id, organizationId, version: 3, title: 'Private title', description: 'Private description' }
const { scope, resolutionScope } = approvalOptions(actor, incident)
const approval = { scope: resolutionScope, symptom: 'Connection lost', impact: 'A team cannot work', approved: true }

test('approval for one purpose cannot authorize the other', () => {
  assert.throws(() => approvedSummary(actor, incident, approval), { status: 403 })
  assert.throws(() => approvedSummary(actor, incident, { ...approval, scope }, 'resolution'), { status: 403 })
})

for (const mode of ['success', 'demoted', 'changed', 'invalid']) {
  test('private resolution route: ' + mode, async t => {
    let role = 'ADMIN'
    let version = 3
    let calls = 0
    const tx = {
      $queryRaw: async () => [],
      membership: { findFirst: async () => ({ ...actor, role }) },
      incident: { findFirst: async () => ({ ...incident, version }) },
    }
    const auth = { asUser: (_, work) => work(tx, actor.userId) }
    const provider = { async generate(kind, input) {
      calls++
      assert.equal(kind, 'resolution')
      assert.deepEqual(input, { title: approval.symptom, description: approval.impact })
      if (mode === 'demoted') role = 'AGENT'
      if (mode === 'changed') version++
      const result = await createMockProvider().generate(kind, input)
      if (mode === 'invalid') result.troubleshootingSteps = []
      return result
    } }
    const app = express()
    app.use(express.json())
    app.use('/:workspaceId/:incidentId', triageRoutes(auth, { requiresSummary: true, provider }))
    app.use((error, req, res, next) => res.sendStatus(error.status || 500))
    const server = app.listen(0, '127.0.0.1')
    t.after(() => new Promise(resolve => server.close(resolve)))
    await once(server, 'listening')
    const post = body => fetch('http://127.0.0.1:' + server.address().port + '/' + organizationId + '/' + id + '/ai/resolution-draft',
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    const body = { version, approval }
    for (role of ['AGENT', 'REPORTER']) assert.equal((await post(body)).status, 403)
    role = 'ADMIN'
    assert.equal((await post({ version })).status, 403)
    assert.equal((await post({ version, approval: { ...approval, scope } })).status, 403)
    assert.equal((await post({ version, approval: { ...approval, notes: 'private' } })).status, 400)
    assert.equal((await post({ version: 2, approval })).status, 409)
    assert.equal(calls, 0)
    const response = await post(body)
    assert.equal(calls, 1)
    assert.equal(response.status, { success: 200, demoted: 403, changed: 409, invalid: 502 }[mode])
    if (mode === 'success') {
      assert.match(response.headers.get('cache-control'), /no-store/)
      const data = await response.json()
      assert.equal(data.version, version)
      assert.deepEqual(Object.keys(data.draft).sort(),
        ['possibleRootCause', 'recommendedResolution', 'safetyWarnings', 'troubleshootingSteps'])
    }
  })
}
