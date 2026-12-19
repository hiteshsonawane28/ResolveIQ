import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:net'
import test from 'node:test'
import { readAiConfig } from '../src/ai/config.ts'
import { validateRecommendation } from '../src/ai/contracts.ts'
import { AiProviderError } from '../src/ai/errors.ts'
import { createGeminiProvider } from '../src/ai/gemini-provider.ts'
import { createMockProvider } from '../src/ai/mock-provider.ts'
import { createAiProvider } from '../src/ai/provider.ts'

import { approvalOptions, approvalSchema, approvedSummary, generationBudget } from '../src/ai/triage-approval.ts'
import { readTriageRuntime } from '../src/ai/triage-runtime.ts'

const incident = { title: 'Synthetic application error', description: 'One test account could not open the demo app.' }
const env = {
  AI_PROVIDER: 'gemini',
  GEMINI_API_KEY: 'synthetic-provider-key-for-tests',
  GEMINI_TEXT_MODEL: 'gemini-test-text',
  GEMINI_EMBEDDING_MODEL: 'models/gemini-embedding-test',
}
const config = readAiConfig(env)
const category = {
  category: 'SOFTWARE', confidence: 0.75, explanation: 'A demo application is affected.', keywords: ['application'],
}
const priority = {
  priority: 'P3', confidence: 0.65, explanation: 'Only one test account reported the issue.',
  potentialImpact: 'The demo app may be unavailable to one test user.', urgency: 'MEDIUM',
}
const resolution = {
  troubleshootingSteps: ['Confirm the affected application version.'],
  possibleRootCause: 'The application configuration may have changed.',
  recommendedResolution: 'Review the approved settings with the support owner.',
  similarIncidentIds: [],
  safetyWarnings: ['Confirm impact before changing shared settings.'],
}

function responds(text) {
  return createGeminiProvider(config, async () => ({ text }))
}

test('valid configuration uses explicit model names and a bounded timeout', () => {
  assert.deepEqual(readAiConfig({ ...env, GEMINI_TIMEOUT_MS: '3200' }), {
    provider: 'gemini', apiKey: env.GEMINI_API_KEY, textModel: env.GEMINI_TEXT_MODEL,
    embeddingModel: env.GEMINI_EMBEDDING_MODEL, timeoutMs: 3200,
  })
  assert.equal(config.timeoutMs, 10_000)
})

test('invalid provider, model, and timeout values fail validation without echoing values', () => {
  for (const override of [
    { AI_PROVIDER: 'unsupported-private-value' }, { AI_PROVIDER: '' },
    { GEMINI_TEXT_MODEL: '' }, { GEMINI_TEXT_MODEL: 'https://example.test/model' },
    { GEMINI_TEXT_MODEL: 'gemini-embedding-test' }, { GEMINI_EMBEDDING_MODEL: '' },
    { GEMINI_EMBEDDING_MODEL: 'gemini-test-text' }, { GEMINI_TIMEOUT_MS: '0' },
    { GEMINI_TIMEOUT_MS: '60001' }, { GEMINI_TIMEOUT_MS: '1.5' },
    { GEMINI_TIMEOUT_MS: 'Infinity' }, { GEMINI_TIMEOUT_MS: '' },
  ]) {
    assert.throws(() => readAiConfig({ ...env, ...override }), {
      code: 'INVALID_CONFIGURATION', message: 'AI provider configuration is invalid.',
    })
  }
})

test('live Gemini rejects missing, blank, or placeholder API keys', () => {
  for (const apiKey of [undefined, ' ', 'REPLACE_WITH_YOUR_API_KEY']) {
    assert.throws(() => readAiConfig({ ...env, GEMINI_API_KEY: apiKey }), { code: 'INVALID_CONFIGURATION' })
  }
})

test('disabled provider requires no Gemini configuration and creates no adapter', () => {
  assert.deepEqual(readAiConfig({}), { provider: 'disabled' })
  assert.equal(createAiProvider(readAiConfig({ AI_PROVIDER: 'disabled', GEMINI_TIMEOUT_MS: 'invalid' })), null)
})

async function freePort() {
  const listener = createServer().listen(0, '127.0.0.1')
  await once(listener, 'listening')
  const { port } = listener.address()
  await new Promise((resolve, reject) => listener.close(error => error ? reject(error) : resolve()))
  return port
}

for (const provider of ['disabled', 'invalid-provider-for-test']) {
  test(`server starts with ${provider} and no Gemini key`, { timeout: 12_000 }, async () => {
    const port = await freePort()
    const child = spawn(process.execPath, ['--experimental-strip-types', 'src/index.ts'], {
      cwd: new URL('..', import.meta.url),
      env: {
        ...process.env,
        PORT: String(port),
        NODE_ENV: 'test',
        JWT_SECRET: 'synthetic-jwt-signing-key-for-startup-test',
        DATABASE_URL: '',
        AI_PROVIDER: provider,
        GEMINI_API_KEY: '',
        GEMINI_TEXT_MODEL: 'synthetic-text-model-not-for-logs',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    const closed = once(child, 'close')
    let logs = ''
    child.stdout.on('data', chunk => { logs += chunk })
    child.stderr.on('data', chunk => { logs += chunk })
    try {
      await once(child.stdout, 'data', { signal: AbortSignal.timeout(8_000) })
      const response = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(2_000) })
      assert.equal(response.status, 200)
      assert.deepEqual(await response.json(), { service: 'resolveiq-api', status: 'ok' })
      assert.ok(!logs.includes('synthetic-text-model-not-for-logs'))
      assert.ok(!logs.includes('synthetic-jwt-signing-key-for-startup-test'))
      if (provider === 'disabled') assert.ok(!logs.includes('configuration is invalid'))
      else {
        assert.match(logs, /AI provider disabled because its configuration is invalid/)
        assert.ok(!logs.includes(provider))
      }
    } finally {
      child.kill()
      await closed
    }
  })
}

test('valid structured responses for all recommendation kinds are returned', async () => {
  for (const [kind, expected] of [['categorization', category], ['priority', priority], ['resolution', resolution]]) {
    const result = await responds(JSON.stringify(expected)).generate(kind, incident)
    assert.deepEqual(result, expected)
  }
})

test('Gemini request carries only allowlisted incident text and disables tools by omission', async () => {
  const adapter = createGeminiProvider(config, async request => {
    assert.equal(request.model, env.GEMINI_TEXT_MODEL)
    assert.deepEqual(JSON.parse(request.contents), incident)
    assert.equal(request.config.responseMimeType, 'application/json')
    assert.equal(request.config.responseJsonSchema.additionalProperties, false)
    assert.ok(request.config.abortSignal instanceof AbortSignal)
    assert.equal(request.config.tools, undefined)
    assert.ok(!JSON.stringify(request).includes(env.GEMINI_API_KEY))
    return { text: JSON.stringify(category) }
  })
  await adapter.generate('categorization', incident)

  let called = false
  const guarded = createGeminiProvider(config, async () => {
    called = true
    return { text: JSON.stringify(category) }
  })
  for (const input of [
    { ...incident, internalNotes: 'Private note' },
    { ...incident, privateEvents: ['Private event'] },
    { ...incident, title: '' },
    { ...incident, description: 'x'.repeat(4001) },
  ]) {
    await assert.rejects(guarded.generate('categorization', input), { code: 'INVALID_REQUEST' })
  }
  assert.equal(called, false)
})

test('malformed, missing, oversized and nonconforming responses fail closed', async () => {
  for (const invalid of [
    undefined, '{', 'x'.repeat(16_385), JSON.stringify({ ...category, category: 'UNKNOWN' }),
    JSON.stringify({ ...category, explanation: 'x'.repeat(401) }),
    JSON.stringify({ ...category, keywords: [] }), JSON.stringify({ ...category, keywords: Array(9).fill('extra') }),
    JSON.stringify({ ...category, unexpected: true }),
  ]) {
    await assert.rejects(responds(invalid).generate('categorization', incident), { code: 'INVALID_RESPONSE' })
  }
  await assert.rejects(responds(JSON.stringify({ ...priority, priority: 'P5' })).generate('priority', incident),
    { code: 'INVALID_RESPONSE' })
  await assert.rejects(responds(JSON.stringify({ ...resolution, troubleshootingSteps: [] })).generate('resolution', incident),
    { code: 'INVALID_RESPONSE' })
})

test('invalid confidence scores fail contract validation', async () => {
  for (const confidence of [-0.01, 1.01, '0.8', NaN]) {
    assert.throws(() => validateRecommendation('categorization', { ...category, confidence }), { code: 'INVALID_RESPONSE' })
  }
  await assert.rejects(responds(JSON.stringify({ ...priority, confidence: 2 })).generate('priority', incident),
    { code: 'INVALID_RESPONSE' })
})

test('resolution adapter rejects references when no historical context was supplied', async () => {
  const output = { ...resolution, similarIncidentIds: ['00000000-0000-4000-8000-000000000001'] }
  assert.deepEqual(validateRecommendation('resolution', output), output)
  await assert.rejects(responds(JSON.stringify(output)).generate('resolution', incident), { code: 'INVALID_RESPONSE' })
})

test('deadline rejects and aborts even when the transport ignores cancellation', async () => {
  let signal
  let finish
  const adapter = createGeminiProvider({ ...config, timeoutMs: 10 }, request => {
    signal = request.config.abortSignal
    return new Promise(resolve => { finish = resolve })
  })
  await assert.rejects(adapter.generate('categorization', incident), { code: 'TIMEOUT' })
  assert.equal(signal.aborted, true)
  finish({ text: JSON.stringify(category) })
})

const providerErrors = [
  ['rate limiting', { status: 429, message: 'Quota exceeded (GenerateRequestsPerMinute)' }, 'RATE_LIMITED'],
  ['quota exhaustion', { status: 429, message: JSON.stringify({
    error: { code: 429, status: 'RESOURCE_EXHAUSTED', details: [{ reason: 'QUOTA_EXHAUSTED' }] },
  }) }, 'QUOTA_EXHAUSTED'],
  ['network failure', new TypeError('fetch failed'), 'NETWORK_FAILURE'],
  ['upstream timeout', { status: 504, message: 'Gateway deadline' }, 'TIMEOUT'],
  ['service failure', { status: 503, message: 'Service unavailable' }, 'PROVIDER_UNAVAILABLE'],
  ['provider rejection', { status: 400, message: 'Rejected' }, 'PROVIDER_REJECTED'],
]

for (const [name, detail, expected] of providerErrors) {
  test(`${name} maps to a safe error without upstream content`, async () => {
    const sentinel = 'PRIVATE_UPSTREAM_CONTENT'
    const adapter = createGeminiProvider(config, async () => {
      if (detail instanceof Error) {
        throw new TypeError(detail.message + ' ' + sentinel)
      }
      if (detail.message.startsWith('{')) {
        const envelope = JSON.parse(detail.message)
        envelope.error.message = sentinel
        throw { ...detail, message: JSON.stringify(envelope) }
      }
      throw { ...detail, message: detail.message + ' ' + sentinel }
    })
    await assert.rejects(adapter.generate('priority', incident), error => {
      assert.ok(error instanceof AiProviderError)
      assert.equal(error.code, expected)
      assert.ok(!error.message.includes(sentinel))
      assert.equal(error.cause, undefined)
      return true
    })
  })
}

test('mock provider is deterministic for every contract and needs no credentials', async () => {
  const provider = createAiProvider(readAiConfig({ AI_PROVIDER: 'mock' }))
  for (const kind of ['categorization', 'priority', 'resolution']) {
    const first = await provider.generate(kind, incident)
    assert.deepEqual(await provider.generate(kind, incident), first)
    assert.deepEqual(validateRecommendation(kind, first), first)
  }
})

test('mock provider can produce deterministic failures', async () => {
  for (const code of ['TIMEOUT', 'RATE_LIMITED', 'QUOTA_EXHAUSTED', 'NETWORK_FAILURE', 'INVALID_RESPONSE']) {
    await assert.rejects(createMockProvider(code).generate('categorization', incident), { code })
  }
})

test('Gemini approval is admin-only and bound to user, workspace, incident and version', () => {
  const admin = { role: 'ADMIN', userId: 'one', organizationId: 'a' }
  const source = { id: 'first', version: 1, title: 'private title', description: 'private details' }
  const { scope, symptoms, impacts } = approvalOptions(admin, source)
  const approved = { scope, approved: true, symptom: symptoms[2], impact: impacts[3] }
  assert.equal(readTriageRuntime(env).requiresSummary, true)
  assert.deepEqual(approvedSummary(admin, source, approvalSchema.parse(approved)),
    { title: 'Connection lost', description: 'A team cannot work' })
  assert.throws(() => approvedSummary(admin, source), { status: 403 })
  for (const change of [{ role: 'REPORTER' }, { role: 'AGENT' }, { userId: 'two' }, { organizationId: 'b' }]) {
    assert.throws(() => approvedSummary({ ...admin, ...change }, source, approved), { status: 403 })
  }
  for (const change of [{ id: 'other' }, { version: 2 }]) {
    assert.throws(() => approvedSummary(admin, { ...source, ...change }, approved), { status: 403 })
  }
  for (const change of [{ approved: false }, { approved: 'true' }, { approved: undefined },
    { symptom: source.title }, { impact: source.description }, { note: 'private' }, { scope: null }]) {
    assert.equal(approvalSchema.safeParse({ ...approved, ...change }).success, false)
  }
})

test('summary generation burst limits are bounded by workspace and instance and expire', () => {
  const consume = generationBudget()
  for (const name of ['a', 'b', 'c']) {
    consume(name, 0)
    consume(name, 0)
    assert.throws(() => consume(name, 59999), { status: 429 })
  }
  assert.throws(() => consume('d', 59999), { status: 429 })
  consume('a', 60000)
})
