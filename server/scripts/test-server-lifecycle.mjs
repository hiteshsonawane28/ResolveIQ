import assert from 'node:assert/strict'
import { once } from 'node:events'
import { Agent, createServer, get } from 'node:http'
import test from 'node:test'
import { createShutdown, readListenOptions } from '../src/server-lifecycle.ts'

test('defaults to loopback and port 3001 even in production mode', () => {
  assert.deepEqual(readListenOptions({ NODE_ENV: 'production' }), { host: '127.0.0.1', port: 3001 })
})

test('supports Render binding only when HOST is explicitly set', () => {
  assert.deepEqual(readListenOptions({ PORT: '10000' }), { host: '127.0.0.1', port: 10000 })
  assert.deepEqual(readListenOptions({ HOST: '0.0.0.0', PORT: '10000' }), { host: '0.0.0.0', port: 10000 })
  assert.deepEqual(readListenOptions({ HOST: '::1', PORT: '65535' }), { host: '::1', port: 65535 })
})

test('rejects malformed ports and blank or URL-style hosts', () => {
  for (const PORT of ['', '0', '-1', '65536', '1.5', '0x1000', '80e1', 'invalid']) {
    assert.throws(() => readListenOptions({ PORT }), /PORT must be an integer/)
  }
  for (const HOST of ['', '   ', 'http://localhost', '127.0.0.1:3001', 'host name']) {
    assert.throws(() => readListenOptions({ HOST }), /HOST must be an IP address or hostname/)
  }
})

function lifecycle({ disconnect = async () => {}, drainTimeoutMs = 1000, shutdownTimeoutMs = 2000 } = {}) {
  const calls = []
  const exited = Promise.withResolvers()
  let completeClose
  const server = {
    prependListener() {},
    closeIdleConnections() {},
    close(done) {
      calls.push('close')
      completeClose = done
    },
    closeAllConnections() {
      calls.push('force-close')
      completeClose()
    },
  }
  const shutdown = createShutdown(server, async () => {
    calls.push('disconnect')
    await disconnect()
  }, {
    drainTimeoutMs,
    shutdownTimeoutMs,
    exit(code) {
      calls.push('exit')
      exited.resolve(code)
    },
  })
  return { shutdown, calls, exitCode: exited.promise, completeClose: error => completeClose(error) }
}

test('stops accepting connections once and waits for drain, then awaits disconnect', async () => {
  const cleanup = Promise.withResolvers()
  const disconnected = Promise.withResolvers()
  const app = lifecycle({ disconnect: () => {
    disconnected.resolve()
    return cleanup.promise
  } })
  app.shutdown()
  app.shutdown()
  assert.deepEqual(app.calls, ['close'])
  app.completeClose()
  await disconnected.promise
  assert.deepEqual(app.calls, ['close', 'disconnect'])
  app.shutdown()
  cleanup.resolve()
  assert.equal(await app.exitCode, 0)
  assert.deepEqual(app.calls, ['close', 'disconnect', 'exit'])
})

test('force-closes stalled HTTP connections at the drain deadline', async () => {
  const app = lifecycle({ drainTimeoutMs: 5 })
  app.shutdown()
  assert.equal(await app.exitCode, 1)
  assert.deepEqual(app.calls, ['close', 'force-close', 'disconnect', 'exit'])
})

test('exits at the overall deadline if disconnect stalls', async () => {
  const cleanup = Promise.withResolvers()
  const app = lifecycle({ disconnect: () => cleanup.promise, shutdownTimeoutMs: 15 })
  app.shutdown()
  app.completeClose()
  assert.equal(await app.exitCode, 1)
  cleanup.reject(new Error('late disconnect rejection'))
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(app.calls, ['close', 'disconnect', 'exit'])
})

test('contains HTTP close and database disconnect failures', async () => {
  const app = lifecycle({ disconnect: async () => { throw new Error('fixture disconnect failure') } })
  app.shutdown()
  app.completeClose(new Error('fixture close failure'))
  assert.equal(await app.exitCode, 1)
  assert.deepEqual(app.calls, ['close', 'disconnect', 'exit'])
})

test('cleans up after a listener startup failure', async () => {
  const app = lifecycle()
  app.shutdown(1)
  app.completeClose(Object.assign(new Error('not listening'), { code: 'ERR_SERVER_NOT_RUNNING' }))
  assert.equal(await app.exitCode, 1)
  assert.deepEqual(app.calls, ['close', 'disconnect', 'exit'])
})

async function bindLoopback(t, server) {
  t.after(() => {
    server.closeAllConnections()
    if (server.listening) server.close()
  })
  // The OS picks the port. Check it before making any HTTP request.
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address()
  assert.ok(port !== 55432 && port !== 55433, 'Do not contact a reserved database port')
  return port
}

function getResponse(port, agent) {
  const started = Promise.withResolvers()
  const result = Promise.withResolvers()
  const request = get({ host: '127.0.0.1', port, agent }, response => {
    const chunks = []
    response.on('data', chunk => chunks.push(chunk))
    response.on('error', result.reject)
    response.on('end', () => result.resolve({
      status: response.statusCode,
      connection: response.headers.connection,
      body: Buffer.concat(chunks).toString(),
    }))
  })
  request.once('socket', started.resolve)
  request.on('error', result.reject)
  return { socket: started.promise, result: result.promise }
}

test('a real keep-alive response drains intact and its idle socket closes promptly', { timeout: 5000 }, async t => {
  const received = Promise.withResolvers()
  const release = Promise.withResolvers()
  const exited = Promise.withResolvers()
  const body = 'completed response\n'.repeat(8192)
  const server = createServer(async (_request, response) => {
    received.resolve()
    await release.promise
    response.writeHead(202, { 'Content-Length': Buffer.byteLength(body) })
    response.end(body)
  })
  // Neither peer would normally expire the idle connection during this drain.
  server.keepAliveTimeout = 60_000
  const agent = new Agent({ keepAlive: true })
  t.after(() => agent.destroy())
  let disconnects = 0
  const shutdown = createShutdown(server, async () => { disconnects++ }, {
    drainTimeoutMs: 1000, shutdownTimeoutMs: 2500, exit: exited.resolve,
  })
  const port = await bindLoopback(t, server)
  const inflight = getResponse(port, agent)
  const socketClosed = once(await inflight.socket, 'close')
  await received.promise
  shutdown()
  shutdown()
  assert.equal(server.listening, false)
  assert.equal(disconnects, 0)
  await assert.rejects(getResponse(port, false).result, { code: 'ECONNREFUSED' })

  release.resolve()
  assert.deepEqual(await inflight.result, { status: 202, connection: 'keep-alive', body })
  assert.equal(await exited.promise, 0)
  await socketClosed
  assert.equal(disconnects, 1)
})

test('a real unfinished request still times out and produces a nonzero exit', { timeout: 5000 }, async t => {
  const received = Promise.withResolvers()
  const exited = Promise.withResolvers()
  const server = createServer(() => received.resolve())
  let disconnects = 0
  const shutdown = createShutdown(server, async () => { disconnects++ }, {
    drainTimeoutMs: 50, shutdownTimeoutMs: 2000, exit: exited.resolve,
  })
  const port = await bindLoopback(t, server)
  const inflight = getResponse(port, false)
  const interrupted = assert.rejects(inflight.result, { code: 'ECONNRESET' })
  await received.promise
  shutdown()
  await interrupted
  assert.equal(await exited.promise, 1)
  assert.equal(disconnects, 1)
})
