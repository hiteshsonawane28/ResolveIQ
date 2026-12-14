import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Readable } from 'node:stream'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  prepareProbeReadiness, runFixedProbeWorker, validateProbeInvocation, verifyProbeArtifacts,
} from './migration-session-probe-live.mjs'
import { prepareProbeEnvironment, superviseProbeWorker } from './migration-session-probe.mjs'
import { metadata, mockClientLoader, mockConfig, mockSecret, mockUrl } from './fixtures/migration-session-probe-worker.mjs'

const root = fileURLToPath(new URL('../../', import.meta.url))
const fixturePassword = decodeURIComponent(mockSecret)

function fixture(t) {
  const temp = mkdtempSync(join(tmpdir(), 'resolveiq-live-probe-offline-'))
  const directory = pathToFileURL(join(temp, 'server') + '/')
  mkdirSync(new URL('prisma/', directory), { recursive: true })
  t.after(() => rmSync(temp, { recursive: true }))
  return directory
}

function frame(payload = Buffer.from(fixturePassword), marker = 'RUN!') {
  const header = Buffer.from('RIQ1\0\0\0\0')
  header.writeUInt32BE(payload.length, 4)
  return Buffer.concat([header, payload, Buffer.from(marker)])
}

function worker(t, { bytes, framed, args = [], failure, rows, version, verifyBeforeLoad = () => ({}) } = {}) {
  const calls = []
  const inputBytes = framed ?? frame(bytes)
  const directory = fixture(t)
  return {
    calls,
    bytes: inputBytes,
    result: runFixedProbeWorker({
      args, input: Readable.from([inputBytes]), directory, verifyBeforeLoad,
      importClient: mockClientLoader(calls, { failure, rows, version }),
    }),
  }
}

function assertRedacted(result) {
  const text = JSON.stringify(result)
  assert.ok(!text.includes(mockSecret) && !text.includes(fixturePassword) && !text.includes('postgresql://'))
}

test('reviewed on-disk package, generated Client, runtime and native engine match offline pins', () => {
  const paths = verifyProbeArtifacts(root)
  assert.match(paths.client.href, /\/\.prisma\/client\/index\.js$/)
  assert.match(paths.engine, /query_engine-windows\.dll\.node$/)
})

for (const artifact of [
  'node_modules/@prisma/client/package.json',
  'node_modules/.prisma/client/package.json',
  'node_modules/.prisma/client/index.js',
  'node_modules/@prisma/client/runtime/library.js',
  'node_modules/.prisma/client/query_engine-windows.dll.node',
]) {
  test('rejects altered artifact ' + artifact, () => {
    assert.throws(() => verifyProbeArtifacts(root, {
      read: path => path.toLowerCase().endsWith(artifact.replaceAll('/', '\\').toLowerCase())
        ? Buffer.from('offline substituted artifact')
        : readFileSync(path),
    }), /Pinned Prisma artifact rejected/)
  })
}

test('rejects runtime resolution away from pinned package', () => {
  assert.throws(() => verifyProbeArtifacts(root, {
    resolveRuntime: () => new URL(import.meta.url),
  }), /Pinned generated Prisma Client rejected/)
})

test('rejects arguments before consuming input or invoking the loader', async t => {
  const f = worker(t, { args: ['--url', 'alternate-target'] })
  assert.deepEqual(await f.result, { error: 'preflight rejected' })
  assert.deepEqual(f.calls, [])
  assert.ok(f.bytes.some(byte => byte !== 0))
})

for (const [label, bytes] of [
  ['empty', Buffer.alloc(0)],
  ['blank', Buffer.from('   ')],
  ['malformed UTF-8', Buffer.from([0xff, 0x80])],
  ['control character', Buffer.from('fixture\x00marker')],
  ['line break', Buffer.from('fixture\nmarker')],
  ['too long', Buffer.alloc(4097, 65)],
  ['supplied URL', Buffer.from(mockUrl)],
]) {
  test('rejects and clears ' + label + ' input before loading Prisma', async t => {
    const f = worker(t, { bytes })
    const result = await f.result
    assert.deepEqual(result, { error: 'preflight rejected' })
    assert.deepEqual(f.calls, [])
    assert.ok(f.bytes.every(byte => byte === 0))
    assertRedacted(result)
  })
}

test('shared preflight rejects pooler, alternate host, wrong role and extra option', t => {
  const directory = fixture(t)
  const hostname = new URL(mockUrl).hostname
  for (const url of [
    mockUrl.replace(hostname, hostname.replace('.', '-pooler.')),
    mockUrl.replace(hostname, 'alternate.invalid'),
    mockUrl.replace('resolveiq_migrate', 'resolveiq_app'),
    mockUrl + '&schema=other',
  ]) {
    assert.throws(() => prepareProbeEnvironment([], { ...mockConfig, DIRECT_URL: url }, directory))
  }
})

test('fixed worker clears input and reports only allowlisted synthetic metadata', async t => {
  const f = worker(t)
  const result = await f.result
  assert.deepEqual(result, { row: metadata })
  assert.deepEqual(f.calls, ['load', 'init', 'read-only', 'query', 'disconnect'])
  assert.ok(f.bytes.every(byte => byte === 0))
  assertRedacted(result)
})

test('fixed worker stops before metadata when read-only setup fails', async t => {
  const f = worker(t, { failure: 'read-only' })
  assert.deepEqual(await f.result, { error: 'read-only probe failed' })
  assert.deepEqual(f.calls, ['load', 'init', 'read-only', 'disconnect'])
})

for (const rows of [[], [metadata, metadata], [{ ...metadata, effective_role: 'other' }], [{ ...metadata, unexpected: mockUrl }]]) {
  test('fixed worker rejects invalid metadata', async t => {
    const result = await worker(t, { rows }).result
    assert.deepEqual(result, { error: 'read-only probe failed' })
    assertRedacted(result)
  })
}

for (const [failure, error] of [['init', 'initialization failed'], ['disconnect', 'disconnect failed']]) {
  test('fixed worker redacts ' + failure + ' failure', async t => {
    const result = await worker(t, { failure }).result
    assert.deepEqual(result, { error })
    assertRedacted(result)
  })
}

test('supervisor redacts launch failure', async () => {
  const result = await superviseProbeWorker(() => { throw new Error(mockUrl) }, 10)
  assert.deepEqual(result, { error: 'worker failed' })
  assertRedacted(result)
})

test('supervisor discards late IPC and retains listeners until close', async () => {
  const child = new EventEmitter()
  child.kill = signal => { assert.equal(signal, 'SIGKILL'); return true }
  const result = await superviseProbeWorker(() => child, 5, 5)
  assert.deepEqual(result, { error: 'worker termination unconfirmed' })
  child.emit('message', { row: metadata, leaked: mockUrl })
  assert.doesNotThrow(() => child.emit('error', new Error(mockUrl)))
  assert.equal(child.listenerCount('error'), 1)
  child.emit('close', null, 'SIGKILL')
  assert.equal(child.listenerCount('error'), 0)
  assert.equal(child.listenerCount('message'), 0)
  assertRedacted(result)
})


for (const [label, framed] of [
  ['EOF during header', Buffer.from('RI')],
  ['EOF during payload', frame().subarray(0, 10)],
  ['complete payload without run marker', frame(undefined, '')],
  ['partial run marker', frame(undefined, 'RUN')],
  ['wrong header', Buffer.concat([Buffer.from('NOPE'), frame().subarray(4)])],
  ['duplicate frame', Buffer.concat([frame(), frame()])],
  ['trailing data', Buffer.concat([frame(), Buffer.from('X')])],
]) {
  test('framing rejects ' + label + ' without verifying or loading Prisma', async t => {
    const f = worker(t, { framed, verifyBeforeLoad: () => assert.fail('Pin check invoked') })
    assert.deepEqual(await f.result, { error: 'preflight rejected' })
    assert.deepEqual(f.calls, [])
  })
}

test('complete frame cannot load Prisma until EOF confirms there is no trailing input', async t => {
  const input = new PassThrough()
  const calls = []
  const result = runFixedProbeWorker({
    args: [], input, directory: fixture(t), verifyBeforeLoad: () => ({}),
    importClient: mockClientLoader(calls),
  })
  input.write(frame())
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(calls, [])
  input.end()
  assert.deepEqual(await result, { row: metadata })
})

test('artifact replacement at the pre-load recheck prevents import', async t => {
  verifyProbeArtifacts(root)
  const f = worker(t, {
    verifyBeforeLoad: () => verifyProbeArtifacts(root, {
      read: path => path.endsWith('query_engine-windows.dll.node') ? Buffer.from('replacement') : readFileSync(path),
    }),
  })
  assert.deepEqual(await f.result, { error: 'initialization failed' })
  assert.deepEqual(f.calls, [])
})

test('the exact v22.24.0 runtime reaches readiness after preflight', () => {
  const calls = []
  prepareProbeReadiness('v22.24.0', () => {
    calls.push('preflight')
    return 'v22.24.0'
  }, () => calls.push('ready'))
  assert.deepEqual(calls, ['preflight', 'ready'])
})

for (const version of ['v22.22.1', 'v22.24.1']) {
  test('rejects runtime ' + version + ' before preflight or readiness', () => {
    assert.throws(() => prepareProbeReadiness(version,
      () => assert.fail('preflight invoked'), () => assert.fail('readiness signaled')),
    /Probe host or input rejected/)
  })
}

test('rejects a manifest/runtime version mismatch before readiness', () => {
  assert.throws(() => prepareProbeReadiness('v22.24.0', () => 'v22.22.1',
    () => assert.fail('readiness signaled')), /Probe executable rejected/)
})

test('startup flags and script arguments are rejected', () => {
  assert.doesNotThrow(() => validateProbeInvocation([], []))
  assert.throws(() => validateProbeInvocation([], ['--import', 'synthetic']), /invocation rejected/)
  assert.throws(() => validateProbeInvocation(['--url'], []), /invocation rejected/)
})
