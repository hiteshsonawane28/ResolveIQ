import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  prepareProbeEnvironment, runMigrationSessionProbe, superviseProbeWorker,
} from './migration-session-probe.mjs'
import {
  metadata, mockClientLoader, mockConfig, mockSecret, mockUrl,
} from './fixtures/migration-session-probe-worker.mjs'

const mockWorker = fileURLToPath(new URL('./fixtures/migration-session-probe-worker.mjs', import.meta.url))

function checkout(t) {
  const root = mkdtempSync(join(tmpdir(), 'resolveiq-session-probe-'))
  const server = join(root, 'server')
  const prisma = join(server, 'prisma')
  mkdirSync(prisma, { recursive: true })
  t.after(() => rmSync(root, { recursive: true }))
  return { root, server, prisma, serverDirectory: pathToFileURL(server + '/') }
}

function fixture(t, opts = {}) {
  const dirs = checkout(t)
  const calls = []
  return {
    ...dirs, calls,
    run: () => runMigrationSessionProbe({
      args: [],
      env: mockConfig,
      serverDirectory: dirs.serverDirectory,
      loadClient: mockClientLoader(calls, opts),
      ...opts.params,
    }),
  }
}

function startWorker(dirs, env, testCase, args = []) {
  return spawn(process.execPath, [mockWorker, ...args], {
    cwd: dirs.server,
    env: { ...env, RESOLVEIQ_PROBE_TEST_CASE: testCase },
    shell: false,
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    windowsHide: true,
  })
}

function noSecret(value) {
  const output = JSON.stringify(value)
  assert.ok(!output.includes(mockSecret))
  assert.ok(!output.includes(decodeURIComponent(mockSecret)))
  assert.ok(!output.includes('postgresql://'))
}

test('mock accepts approved target and returns allowlisted metadata after disconnect', async t => {
  const f = fixture(t, { rows: [{ ...metadata, extra: mockUrl }] })
  assert.deepEqual(await f.run(), { row: metadata })
  assert.deepEqual(f.calls, ['load', 'init', 'read-only', 'query', 'disconnect'])
})

test('mock rejects invalid target before the client loader', async t => {
  const f = fixture(t, { params: { env: { ...mockConfig, DIRECT_URL: 'invalid' } } })
  assert.deepEqual(await f.run(), { error: 'preflight rejected' })
  assert.deepEqual(f.calls, [])
})

test('mock rejects unsafe local configuration before the client loader', async t => {
  const f = fixture(t)
  writeFileSync(join(f.root, 'prisma.config.ts'), '// synthetic config')
  assert.deepEqual(await f.run(), { error: 'preflight rejected' })
  assert.deepEqual(f.calls, [])
})

test('mock rejects a different Prisma Client version before initialization', async t => {
  const f = fixture(t, { version: '6.19.2' })
  assert.deepEqual(await f.run(), { error: 'client version rejected' })
  assert.deepEqual(f.calls, ['load'])
})

for (const [name, change] of [
  ['database', { database_name: 'other' }],
  ['session_user', { session_role: 'resolveiq_app' }],
  ['current_user', { effective_role: 'neondb_owner' }],
  ['PostgreSQL major version', { server_version_num: 170007 }],
  ['current_schema', { current_schema: 'other' }],
  ['effective schema', { effective_schemas: ['pg_catalog', 'other', 'public'] }],
  ['search_path', { search_path: mockSecret }],
  ['read-only state', { read_only: false }],
]) {
  test('mock rejects incorrect ' + name, async t => {
    const f = fixture(t, { rows: [{ ...metadata, ...change }] })
    assert.deepEqual(await f.run(), { error: 'read-only probe failed' })
    assert.equal(f.calls.at(-1), 'disconnect')
  })
}

for (const count of [0, 2]) {
  test('mock rejects ' + count + ' metadata rows', async t => {
    const f = fixture(t, { rows: Array(count).fill(metadata) })
    assert.deepEqual(await f.run(), { error: 'read-only probe failed' })
  })
}

test('mock read-only setup failure prevents the metadata query', async t => {
  const f = fixture(t, { failure: 'read-only' })
  assert.deepEqual(await f.run(), { error: 'read-only probe failed' })
  assert.deepEqual(f.calls, ['load', 'init', 'read-only', 'disconnect'])
})

for (const [failure, error] of [
  ['load', 'initialization failed'], ['init', 'initialization failed'],
  ['query', 'read-only probe failed'], ['disconnect', 'disconnect failed'],
]) {
  test('mock handles ' + failure + ' failure without exposing credentials', async t => {
    const result = await fixture(t, { failure }).run()
    assert.deepEqual(result, { error })
    noSecret(result)
  })
}

test('mock reports a timed out worker only after close', async () => {
  const child = new EventEmitter()
  child.kill = signal => {
    assert.equal(signal, 'SIGKILL')
    child.emit('close', null, signal)
    return true
  }
  assert.deepEqual(await superviseProbeWorker(() => child, 5), { error: 'worker timed out' })
})

test('mock keeps a redacting error handler for a late child error after timeout', async () => {
  const child = new EventEmitter()
  let killCount = 0
  child.kill = () => { killCount++; return true }

  const result = await superviseProbeWorker(() => child, 5, 5)
  assert.deepEqual(result, { error: 'worker termination unconfirmed' })
  assert.equal(child.listenerCount('error'), 1)
  assert.doesNotThrow(() => child.emit('error', new Error(mockUrl)))
  assert.equal(killCount, 1)
  child.emit('close', null, 'SIGKILL')
  assert.equal(child.listenerCount('error'), 0)
  noSecret(result)
})

test('mock ignores late IPC before and after the termination grace period', async () => {
  const child = new EventEmitter()
  child.kill = () => {
    child.emit('message', { row: metadata })
    return true
  }

  const result = await superviseProbeWorker(() => child, 5, 5)
  assert.equal(child.listenerCount('message'), 1)
  assert.doesNotThrow(() => child.emit('message', { row: metadata }))
  child.emit('close', 0, null)
  assert.equal(child.listenerCount('message'), 0)
  assert.deepEqual(result, { error: 'worker termination unconfirmed' })
})

for (const [description, kill] of [
  ['kill returning false', () => false],
  ['a synchronous kill exception', () => { throw new Error(mockUrl) }],
]) {
  test('mock does not infer exit from ' + description, async () => {
    const child = new EventEmitter()
    child.kill = kill
    const result = await superviseProbeWorker(() => child, 5, 5)
    assert.deepEqual(result, { error: 'worker termination unconfirmed' })
    assert.equal(child.listenerCount('close'), 1)
    child.emit('close', null, 'SIGKILL')
    assert.equal(child.listenerCount('error'), 0)
    noSecret(result)
  })
}

test('mock waits for delayed close instead of treating a signal request as exit', async () => {
  const child = new EventEmitter()
  child.kill = () => {
    child.emit('kill-requested')
    return true
  }

  const requested = once(child, 'kill-requested')
  const supervised = superviseProbeWorker(() => child, 5)
  let settled = false
  void supervised.then(() => { settled = true })

  await requested
  await Promise.resolve()
  assert.equal(settled, false)
  child.emit('close', null, 'SIGKILL')
  assert.deepEqual(await supervised, { error: 'worker timed out' })
})

test('mock retains listeners and the child reference when close never arrives', async () => {
  const child = new EventEmitter()
  child.kill = () => true
  child.unref = () => assert.fail('Worker reference was removed')
  child.disconnect = () => assert.fail('IPC was disconnected before close')
  child.connected = true

  assert.deepEqual(
    await superviseProbeWorker(() => child, 5, 5), { error: 'worker termination unconfirmed' },
  )
  for (const event of ['close', 'error', 'message']) {
    assert.equal(child.listenerCount(event), 1)
  }
})

test('mock rejects duplicate worker responses even when both rows are valid', async () => {
  const child = new EventEmitter()
  const supervised = superviseProbeWorker(() => child, 1000)
  child.emit('message', { row: metadata })
  child.emit('message', { row: metadata })
  child.emit('close', 0, null)
  assert.deepEqual(await supervised, { error: 'worker failed' })
})

test('mock rejects malformed IPC without exposing raw content', async () => {
  for (const message of [null, [metadata], { row: metadata, error: mockUrl }, { error: mockUrl }, { row: null }]) {
    const child = new EventEmitter()
    const supervised = superviseProbeWorker(() => child, 1000)
    child.emit('message', message)
    child.emit('close', 0, null)
    const result = await supervised
    assert.deepEqual(result, { error: 'worker failed' })
    noSecret(result)
  }
})

test('mock redacts a synchronous launch failure', async () => {
  const result = await superviseProbeWorker(() => { throw new Error(mockUrl) }, 5)
  assert.deepEqual(result, { error: 'worker failed' })
  noSecret(result)
})

test('integration handles a spawn error from the fixed offline worker launcher', async t => {
  const dirs = checkout(t)
  const env = prepareProbeEnvironment([], mockConfig, dirs.serverDirectory)
  const result = await superviseProbeWorker(
    () => startWorker({ ...dirs, server: join(dirs.server, 'missing') }, env, 'success'),
    5000,
  )
  assert.deepEqual(result, { error: 'worker failed' })
  noSecret(result)
})

test('mock stdout and stderr payloads omit extra data and failure details', async t => {
  const success = await fixture(t, { rows: [{ ...metadata, extra: mockUrl }] }).run()
  const failure = await fixture(t, { failure: 'disconnect' }).run()
  assert.deepEqual(success, { row: metadata })
  assert.deepEqual(failure, { error: 'disconnect failed' })
  noSecret({ stdout: success.row, stderr: failure.error })
})

test('mock rejects arbitrary SQL, command and target overrides', async t => {
  for (const args of [['--sql', 'SELECT 1'], ['deploy'], ['--url', 'arbitrary-target']]) {
    const f = fixture(t, { params: { args } })
    assert.deepEqual(await f.run(), { error: 'preflight rejected' })
    assert.deepEqual(f.calls, [])
  }
})

test('integration exercises real configuration discovery in all three locations', t => {
  const dirs = checkout(t)
  assert.doesNotThrow(() => prepareProbeEnvironment([], mockConfig, dirs.serverDirectory))
  for (const [directory, name] of [
    [dirs.root, 'prisma.config'],
    [dirs.server, '.env'],
    [dirs.prisma, '.config'],
    [dirs.prisma, 'Prisma.Config.mjs'],
  ]) {
    const path = join(directory, name)
    if (name === 'prisma.config' || name === '.config') mkdirSync(path)
    else writeFileSync(path, 'synthetic fixture only')
    assert.throws(
      () => prepareProbeEnvironment([], mockConfig, dirs.serverDirectory), /Local Prisma configuration/,
    )
    rmSync(path, { recursive: true })
  }
})

test('integration validates direct endpoint, database, role and TLS before any client import', async t => {
  const f = fixture(t)
  for (const url of [
    mockUrl.replace(targetHostname(), 'other.invalid'),
    mockUrl.replace('/' + metadata.database_name, '/other'),
    mockUrl.replace('resolveiq_migrate', 'resolveiq_app'),
    mockUrl.replace('sslaccept=strict', 'sslaccept=accept_invalid_certs'),
  ]) {
    const result = await runMigrationSessionProbe({
      args: [],
      env: { ...mockConfig, DIRECT_URL: url },
      serverDirectory: f.serverDirectory,
      loadClient: mockClientLoader(f.calls),
    })
    assert.deepEqual(result, { error: 'preflight rejected' })
  }
  assert.deepEqual(f.calls, [])
})

function targetHostname() {
  return new URL(mockUrl).hostname
}

test('integration environment forwards only validated target and approved keys', t => {
  const dirs = checkout(t)
  const env = prepareProbeEnvironment([], {
    ...mockConfig, DATABASE_URL: 'ignored', TEMP: 'synthetic-tmp', DEBUG: mockSecret,
    PGOPTIONS: mockSecret, NODE_OPTIONS: mockSecret, UNRELATED_SECRET: mockSecret,
  }, dirs.serverDirectory)
  assert.deepEqual(Object.keys(env).sort(), ['CHECKPOINT_DISABLE', 'DATABASE_URL', 'TEMP'])
  assert.ok(env.DATABASE_URL === mockUrl)
  assert.equal(env.CHECKPOINT_DISABLE, '1')
  assert.equal(env.TEMP, 'synthetic-tmp')
})

test('integration child does not inherit unrelated parent environment or raw launcher input', async t => {
  const dirs = checkout(t)
  const key = 'RESOLVEIQ_PROBE_UNRELATED'
  assert.equal(Object.hasOwn(process.env, key), false)
  process.env[key] = mockSecret
  t.after(() => { delete process.env[key] })
  const env = prepareProbeEnvironment([], { ...mockConfig, PGOPTIONS: mockSecret }, dirs.serverDirectory)
  const child = startWorker(dirs, env, 'success')
  assert.deepEqual(await superviseProbeWorker(() => child, 5000), { row: metadata })
})

test('integration times out and confirms termination of a real stalled worker', async t => {
  const dirs = checkout(t)
  const env = prepareProbeEnvironment([], mockConfig, dirs.serverDirectory)
  const child = startWorker(dirs, env, 'hang')
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  })
  const [message] = await once(child, 'message', { signal: AbortSignal.timeout(5000) })
  assert.deepEqual(message, { ready: true })
  assert.deepEqual(await superviseProbeWorker(() => child, 100), { error: 'worker timed out' })
  assert.equal(child.signalCode, 'SIGKILL')
})

for (const [mode, error] of [['init', 'initialization failed'], ['disconnect', 'disconnect failed']]) {
  test('integration handles worker ' + mode + ' failure without secret output', async t => {
    const dirs = checkout(t)
    const env = prepareProbeEnvironment([], mockConfig, dirs.serverDirectory)
    const result = await superviseProbeWorker(() => startWorker(dirs, env, mode), 5000)
    assert.deepEqual(result, { error })
    noSecret(result)
  })
}

test('integration discards raw worker stdout and stderr and validates its result', async t => {
  const dirs = checkout(t)
  const env = prepareProbeEnvironment([], mockConfig, dirs.serverDirectory)
  const child = startWorker(dirs, env, 'noisy')
  assert.equal(child.stdout, null)
  assert.equal(child.stderr, null)
  const result = await superviseProbeWorker(() => child, 5000)
  assert.deepEqual(result, { row: metadata })
  noSecret(result)
})

test('integration worker refuses command, SQL and URL arguments', async t => {
  const dirs = checkout(t)
  const env = prepareProbeEnvironment([], mockConfig, dirs.serverDirectory)
  for (const args of [['deploy'], ['--sql', 'SELECT 1'], ['--url', 'arbitrary-target']]) {
    const result = await superviseProbeWorker(() => startWorker(dirs, env, 'success', args), 5000)
    assert.deepEqual(result, { error: 'preflight rejected' })
    noSecret(result)
  }
})
