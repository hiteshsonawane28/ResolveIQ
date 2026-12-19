import assert from 'node:assert/strict'
import test from 'node:test'
import { suggestTriage } from '../src/incidents/suggestTriage.ts'
import { approvalOptions } from '../../server/src/ai/triage-approval.ts'

const options = approvalOptions({ role: 'ADMIN', userId: 'test', organizationId: 'a' }, { id: 'b', version: 1 })
const suggest = (title, description = '') => suggestTriage(title, description, options)

test('uses saved title and description independently, emitting only fixed choices', () => {
  assert.deepEqual(suggest('Network unavailable', 'Our entire team cannot work. Reference synthetic@example.invalid'), {
    symptom: 'Connection lost', impact: 'A team cannot work',
  })
  assert.deepEqual(suggest('One user is blocked', 'The application crashes.'), {
    symptom: 'Application crashes', impact: 'One person cannot work',
  })
  assert.deepEqual(suggest('PRINTER not working', 'My team can continue with a workaround.'), {
    symptom: 'Peripheral malfunction', impact: 'A team can continue with a workaround',
  })
  assert.equal(suggest('Sign-in failed', 'Multiple teams cannot work').impact, 'Multiple teams cannot work')
  assert.equal(suggest('Workaround available for one employee').impact, 'One person can continue with a workaround')
})

test('covers common symptoms including punctuation and capitalization', () => {
  for (const [title, symptom] of [
    ['Cannot log in', 'Sign-in fails'], ['Access denied', 'Permission denied'],
    ['Slow Wi-Fi', 'Network is slow'], ['App freezes', 'Unexpected application behavior'],
    ['Laptop won\u2019t boot', 'Device will not start'], ['Service is unavailable', 'Service unavailable'],
  ]) assert.equal(suggest(title).symptom, symptom)
})

test('ambiguous and unsupported choices remain manual', () => {
  for (const title of ['Network down and app crashes', 'Network is not down', 'Issue resolved: access denied',
    'No crashes', 'Need help']) assert.equal(suggest(title).symptom, '')
  for (const text of ['Unable to work', 'Entire team affected', 'One person cannot work but a workaround is available',
    'One user cannot work. Multiple teams unaffected.', 'Team can still work', 'Impact unknown']) {
    assert.equal(suggest('', text).impact, '')
  }
  assert.deepEqual(suggestTriage('Network down', 'Our team cannot work', { symptoms: [], impacts: [] }),
    { symptom: '', impact: '' })
})
