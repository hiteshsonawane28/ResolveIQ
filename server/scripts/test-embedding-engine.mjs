import assert from 'node:assert/strict'
import test from 'node:test'
import { generateIncidentEmbedding, prepareIncidentEmbeddingText } from '../src/ai/embedding-provider.ts'
import { cosineSimilarity, createEmbeddingScorer } from '../src/ai/embedding-similarity.ts'
import { mockEmbeddingProvider } from '../src/ai/mock-embedding-provider.ts'

function vector(first, second = 0) {
  return [first, second, ...Array(766).fill(0)]
}

test('exact cosine and normalized scores for identical, orthogonal, and opposite vectors', () => {
  const query = vector(1)
  const score = createEmbeddingScorer(query)
  for (const [candidate, cosine, normalized] of [
    [vector(3), 1, 1], [vector(0, 2), 0, 0.5], [vector(-2), -1, 0],
  ]) {
    assert.equal(cosineSimilarity(query, candidate), cosine)
    assert.equal(score(candidate), normalized)
  }
  assert.equal(cosineSimilarity(vector(3e38), vector(1e-40)), 1)
})

test('rejects invalid query and candidate vectors, and skips malformed stored values', () => {
  const query = vector(1)
  const score = createEmbeddingScorer(query)
  for (const malformed of [
    null, {}, Array(767).fill(1), Array(769).fill(1), Array(768), vector(0),
    vector(NaN), vector(Infinity), vector(-Infinity), vector('1'), vector(null),
    vector(Number.MAX_VALUE), vector(Number.MIN_VALUE),
  ]) {
    assert.throws(() => cosineSimilarity(query, malformed), /incident embedding/i)
    assert.throws(() => createEmbeddingScorer(malformed), /incident embedding/i)
    assert.equal(score(malformed), null)
  }
  assert.equal(score(query), 1)
})

test('prepares only title and description and fingerprints the exact text snapshot', () => {
  const source = {
    title: ' Cafe\u0301\tWi-Fi ',
    description: ' Can   not\r\nconnect ',
    get comments() { throw new Error('Comments must not be read.') },
    get events() { throw new Error('Events must not be read.') },
    get resolution() { throw new Error('Resolution must not be read.') },
  }
  const prepared = prepareIncidentEmbeddingText(source)
  assert.equal(prepared.text, 'Café Wi-Fi\nCan not connect')
  assert.equal(prepared.inputFormatVersion, 1)
  assert.match(prepared.sourceTextFingerprint, /^[0-9a-f]{64}$/)
  const sameText = prepareIncidentEmbeddingText({ title: 'Café Wi-Fi', description: 'Can not connect' })
  assert.equal(prepared.text, sameText.text)
  assert.notEqual(prepared.sourceTextFingerprint, sameText.sourceTextFingerprint)
  assert.notEqual(sameText.sourceTextFingerprint,
    prepareIncidentEmbeddingText({ title: 'Café Wi-Fi', description: 'Connected' }).sourceTextFingerprint)
  assert.throws(() => prepareIncidentEmbeddingText({ title: '', description: 'Cannot connect' }), { status: 400 })
})

test('mock provider returns repeatable finite 768-dimensional vectors without network services', async () => {
  const first = await generateIncidentEmbedding(mockEmbeddingProvider, 'Wi-Fi cannot connect')
  assert.equal(mockEmbeddingProvider.provider, 'mock')
  assert.equal(mockEmbeddingProvider.model, 'deterministic-mock-embedding-v1')
  assert.equal(first.length, 768)
  assert.ok(first.every(Number.isFinite))
  assert.deepEqual(first, await generateIncidentEmbedding(mockEmbeddingProvider, 'Wi-Fi cannot connect'))
  assert.notDeepEqual(first, await generateIncidentEmbedding(mockEmbeddingProvider, 'Printer jam on second floor'))
  assert.equal((await generateIncidentEmbedding(mockEmbeddingProvider, '...')).length, 768)
})

test('provider failures and invalid output surface safe errors', async () => {
  const provider = { provider: 'fixture', model: 'fixture-model' }
  for (const invalid of [vector(NaN), vector(Infinity), vector(0), [], null]) {
    await assert.rejects(
      generateIncidentEmbedding({ ...provider, embed: async () => invalid }, 'Synthetic incident'),
      { code: 'INVALID_RESPONSE' },
    )
  }
  await assert.rejects(generateIncidentEmbedding({
    ...provider,
    embed: async () => { throw new Error('private raw provider message') },
  }, 'Synthetic incident'), { code: 'PROVIDER_UNAVAILABLE', message: 'The AI provider is temporarily unavailable.' })
})
