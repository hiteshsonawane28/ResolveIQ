import assert from 'node:assert/strict'
import test from 'node:test'
import { summarizeIncidentCounts } from '../src/incidents/dashboard-summary.ts'

const group = (status, priority, count) => ({ status, priority, count })
const sum = counts => Object.values(counts).reduce((total, count) => total + count, 0)

test('empty input includes all five statuses and four priorities', () => {
  assert.deepEqual(summarizeIncidentCounts([]), {
    activeIncidents: 0, activeP1Incidents: 0,
    incidentsByStatus: { OPEN: 0, ACKNOWLEDGED: 0, IN_PROGRESS: 0, RESOLVED: 0, CLOSED: 0 },
    activeIncidentsByPriority: { P1: 0, P2: 0, P3: 0, P4: 0 },
  })
})

test('mixed groups reconcile across statuses and active priorities, independent of row order', () => {
  const rows = [
    group('OPEN', 'P1', 2), group('OPEN', 'P3', 3), group('ACKNOWLEDGED', 'P2', 4),
    group('IN_PROGRESS', 'P1', 1), group('RESOLVED', 'P1', 6), group('CLOSED', 'P4', 7),
  ]
  const result = summarizeIncidentCounts(rows)
  assert.deepEqual(result, {
    activeIncidents: 10, activeP1Incidents: 3,
    incidentsByStatus: { OPEN: 5, ACKNOWLEDGED: 4, IN_PROGRESS: 1, RESOLVED: 6, CLOSED: 7 },
    activeIncidentsByPriority: { P1: 3, P2: 4, P3: 3, P4: 0 },
  })
  assert.equal(sum(result.incidentsByStatus), rows.reduce((total, row) => total + row.count, 0))
  assert.equal(sum(result.activeIncidentsByPriority), result.activeIncidents)
  assert.deepEqual(summarizeIncidentCounts(rows.toReversed()), result)
})

test('resolved and closed P1 incidents contribute only to lifecycle totals', () => {
  const result = summarizeIncidentCounts([group('RESOLVED', 'P1', 4), group('CLOSED', 'P1', 8)])
  assert.equal(result.activeP1Incidents, 0)
  assert.equal(result.activeIncidents, 0)
  assert.equal(sum(result.activeIncidentsByPriority), 0)
  assert.equal(sum(result.incidentsByStatus), 12)
})

test('one in-progress P1 counts once and missing buckets stay zero', () => {
  assert.deepEqual(summarizeIncidentCounts([group('IN_PROGRESS', 'P1', 1)]), {
    activeIncidents: 1, activeP1Incidents: 1,
    incidentsByStatus: { OPEN: 0, ACKNOWLEDGED: 0, IN_PROGRESS: 1, RESOLVED: 0, CLOSED: 0 },
    activeIncidentsByPriority: { P1: 1, P2: 0, P3: 0, P4: 0 },
  })
})

test('duplicate pairs are rejected even when the first count is zero', () => {
  assert.throws(() => summarizeIncidentCounts([group('OPEN', 'P1', 0), group('OPEN', 'P1', 2)]), /duplicate/i)
})

test('counts must be nonnegative safe integers', () => {
  for (const count of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '1', null, undefined, true]) {
    assert.throws(() => summarizeIncidentCounts([group('OPEN', 'P1', count)]), RangeError)
  }
  for (const count of [0, Number.MAX_SAFE_INTEGER]) {
    assert.equal(summarizeIncidentCounts([group('OPEN', 'P1', count)]).activeIncidents, count)
  }
})

test('safe individual counts cannot overflow a returned total', () => {
  for (const pair of [
    [group('CLOSED', 'P1', Number.MAX_SAFE_INTEGER), group('CLOSED', 'P2', 1)],
    [group('OPEN', 'P1', Number.MAX_SAFE_INTEGER), group('IN_PROGRESS', 'P1', 1)],
    [group('OPEN', 'P1', Number.MAX_SAFE_INTEGER), group('ACKNOWLEDGED', 'P2', 1)],
  ]) assert.throws(() => summarizeIncidentCounts(pair), /total exceeds/i)
})

test('unknown statuses and priorities are rejected even for zero or inactive groups', () => {
  for (const invalid of ['UNKNOWN', 'open', 'constructor', '__proto__', null, ['P1']]) {
    assert.throws(() => summarizeIncidentCounts([group(invalid, 'P1', 0)]), /invalid incident status/i)
    assert.throws(() => summarizeIncidentCounts([group('CLOSED', invalid, 0)]), /invalid incident priority/i)
  }
})

test('malformed input is rejected', () => {
  for (const input of [null, {}, [null], [{}], [undefined]]) {
    assert.throws(() => summarizeIncidentCounts(input), TypeError)
  }
})
