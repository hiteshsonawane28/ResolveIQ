import assert from 'node:assert/strict'
import { request } from 'node:http'
import { once } from 'node:events'
import test from 'node:test'
import { createApp } from '../src/app.ts'

test('Vercel routes only API paths to the configured HTTPS Render service', async t => {
  const original = process.env.RESOLVEIQ_RENDER_HOST
  t.after(() => {
    if (original === undefined) delete process.env.RESOLVEIQ_RENDER_HOST
    else process.env.RESOLVEIQ_RENDER_HOST = original
  })
  for (const [i, host] of ['', 'localhost', '127.0.0.1:55433', 'test.onrender.com/other', 'user@test.onrender.com', 'test.onrender.com.invalid'].entries()) {
    process.env.RESOLVEIQ_RENDER_HOST = host
    await assert.rejects(import('../../vercel.ts?invalid=' + i), /RESOLVEIQ_RENDER_HOST/)
  }
  process.env.RESOLVEIQ_RENDER_HOST = 'example-service.onrender.com'
  const { config } = await import('../../vercel.ts?valid')
  assert.equal(config.outputDirectory, 'client/dist')
  assert.deepEqual(config.rewrites, [
    { source: '/api/:path*', destination: 'https://example-service.onrender.com/api/:path*' },
  ])
})

test('API liveness, readiness, session cookie and mutation boundaries', async t => {
  let probe = async () => { throw new Error('private database diagnostic') }
  const app = createApp({ $transaction: work => work({
    $executeRaw: async () => 0, $queryRaw: () => probe(),
  }) }, 'synthetic-test-session-secret-32-bytes', true)
  const server = app.listen(0, '127.0.0.1')
  t.after(() => server.close())
  await once(server, 'listening')
  const base = 'http://127.0.0.1:' + server.address().port + '/api'
  assert.equal((await fetch(base + '/health')).status, 200)
  const failed = await fetch(base + '/ready')
  assert.equal(failed.status, 503)
  assert.deepEqual(await failed.json(), { status: 'unavailable' })
  probe = async () => [{ ready: false }]
  assert.equal((await fetch(base + '/ready')).status, 503)
  probe = async () => [{ ready: true }]
  const ok = await fetch(base + '/ready')
  assert.equal(ok.status, 200)
  assert.equal(ok.headers.get('cache-control'), 'no-store')
  const denied = await fetch(base + '/auth/logout', { method: 'POST', headers: { Origin: 'https://other.invalid' } })
  assert.equal(denied.status, 403)
  assert.equal(denied.headers.get('access-control-allow-origin'), null)
  const logout = await fetch(base + '/auth/logout', { method: 'POST', headers: { 'X-ResolveIQ-Request': '1' } })
  assert.equal(logout.status, 204)
  const cookie = logout.headers.get('set-cookie')
  for (const part of ['HttpOnly', 'Secure', 'SameSite=Strict', 'Path=/api']) assert.ok(cookie.includes(part))
  assert.doesNotMatch(cookie, /Domain=/i)
})

test('stalled probes share a deadline, cap outstanding calls and recover', { timeout: 12000 }, async t => {
  const first = Promise.withResolvers()
  const second = Promise.withResolvers()
  let calls = 0
  const db = {
    $transaction(work, options) {
      assert.deepEqual(options, { maxWait: 700, timeout: 1800 })
      calls++
      if (calls === 1) return first.promise
      if (calls === 2) return second.promise
      return Promise.resolve(true)
    },
  }
  const server = createApp(db, 'a'.repeat(32), true).listen(0, '127.0.0.1')
  t.after(() => {
    first.resolve(false)
    second.resolve(false)
    server.close()
  })
  await once(server, 'listening')
  const url = 'http://127.0.0.1:' + server.address().port + '/api/ready'
  const read = async () => (await fetch(url, { signal: AbortSignal.timeout(5000) })).status
  assert.deepEqual(await Promise.all([read(), read(), read()]), [503, 503, 503])
  assert.equal(calls, 1)
  assert.equal(await read(), 503)
  assert.equal(await read(), 503)
  assert.equal(calls, 2)
  first.resolve(false)
  assert.equal(await read(), 200)
  assert.equal(calls, 3)
})

test('spoofed forwarding headers cannot split the login/register budget or consume another peer budget', async t => {
  const app = createApp({}, 'a'.repeat(32), true)
  assert.equal(app.get('trust proxy'), false)
  const server = app.listen(0, '127.0.0.1')
  t.after(() => server.close())
  await once(server, 'listening')
  function attempt(localAddress, i) {
    return new Promise((resolve, reject) => {
      const req = request({
        host: '127.0.0.1', port: server.address().port, localAddress, agent: false,
        path: i % 2 ? '/api/auth/register' : '/api/auth/login', method: 'POST',
        headers: {
          'X-ResolveIQ-Request': '1', 'Content-Type': 'application/json',
          'X-Forwarded-For': '192.0.2.' + i, 'X-Real-IP': '192.0.2.' + i,
          'X-Vercel-Forwarded-For': '192.0.2.' + i,
        },
      }, res => {
        res.resume()
        resolve(res.statusCode)
      })
      req.on('error', reject)
      req.end('{}')
    })
  }
  for (let i = 1; i <= 25; i++) assert.equal(await attempt('127.0.0.1', i), 400)
  assert.equal(await attempt('127.0.0.1', 26), 429)
  assert.equal(await attempt('127.0.0.2', 26), 400)
  assert.equal(await attempt('127.0.0.1', 27), 429)
})
