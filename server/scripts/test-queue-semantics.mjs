import assert from 'node:assert/strict'
import test from 'node:test'
import { filterStaffQueue } from '../src/incidents/queue-semantics.ts'
import { listIncidents } from '../src/incidents/service.ts'

const me = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const other = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const presets = ['unassigned-active', 'my-active']

test('both queues select the expected rows across all five statuses and three assignments', () => {
  const rows = Object.freeze(['CLOSED', 'IN_PROGRESS', 'RESOLVED', 'OPEN', 'ACKNOWLEDGED'].flatMap(status =>
    [other, null, me].map(assigneeId => Object.freeze({ status, assigneeId })),
  ))
  assert.deepEqual(filterStaffQueue(rows, 'unassigned-active', me), [
    { status: 'IN_PROGRESS', assigneeId: null }, { status: 'OPEN', assigneeId: null }, { status: 'ACKNOWLEDGED', assigneeId: null },
  ])
  for (const actor of [me, other]) {
    assert.deepEqual(filterStaffQueue(rows, 'my-active', actor), [
      { status: 'IN_PROGRESS', assigneeId: actor }, { status: 'OPEN', assigneeId: actor }, { status: 'ACKNOWLEDGED', assigneeId: actor },
    ])
  }
})

test('reopening restores eligibility according to the current assignment', () => {
  for (const previous of ['RESOLVED', 'CLOSED']) {
    const incident = { id: 'reopened', status: previous, assigneeId: me }
    const reopened = { ...incident, status: 'IN_PROGRESS' }
    const released = { ...reopened, assigneeId: null }
    assert.deepEqual(filterStaffQueue([incident], 'my-active', me), [])
    assert.deepEqual(filterStaffQueue([reopened], 'my-active', me), [reopened])
    assert.deepEqual(filterStaffQueue([reopened], 'unassigned-active', me), [])
    assert.deepEqual(filterStaffQueue([released], 'my-active', me), [])
    assert.deepEqual(filterStaffQueue([released], 'unassigned-active', me), [released])
  }
})

test('empty inputs return empty queues', () => {
  for (const preset of presets) assert.deepEqual(filterStaffQueue([], preset, me), [])
})

test('staff presets reach the scoped database query before ordering and pagination', async () => {
  const calls = []
  const tx = { incident: { async findMany(args) { calls.push(args); return [] } } }
  const scope = { organizationId: 'workspace', userId: me, role: 'AGENT' }
  for (const queue of presets) {
    await listIncidents(tx, scope, { queue, priority: 'P2', category: 'NETWORK', before: '40', userId: other })
    assert.deepEqual(calls.at(-1), { where: {
      organizationId: scope.organizationId, status: { in: ['OPEN', 'ACKNOWLEDGED', 'IN_PROGRESS'] },
      assigneeId: queue === 'my-active' ? me : null, priority: 'P2', category: 'NETWORK', number: { lt: 40 },
    }, orderBy: { number: 'desc' }, take: 26 })
  }
  await assert.rejects(listIncidents(tx, { ...scope, role: 'REPORTER' }, { queue: 'my-active' }), { status: 403 })
  await assert.rejects(listIncidents(tx, scope, { queue: 'my-active', assigneeId: other }), { status: 400 })
  assert.equal(calls.length, 2)
})

test('invalid or missing caller identity and unknown presets are rejected even for empty inputs', () => {
  for (const preset of presets) {
    for (const id of [undefined, null, '', ' ', 'not-a-uuid', 1]) {
      assert.throws(() => filterStaffQueue([], preset, id), TypeError)
    }
  }
  assert.throws(() => filterStaffQueue([], 'unknown', me), TypeError)
})
