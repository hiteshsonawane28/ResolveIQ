import assert from 'node:assert/strict'
import { randomUUID, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { once } from 'node:events'
import { parseEnv } from 'node:util'
import { PrismaClient } from '@prisma/client'
import { createApp } from '../src/app.ts'
import { setContext } from '../src/db/context.ts'
import { withWorkspace } from '../src/db/workspace.ts'

const ownerUrl = parseEnv(readFileSync(new URL('../.env.migrate', import.meta.url), 'utf8')).DATABASE_URL
if (!ownerUrl) throw new Error('Missing migration connection')
const owner = new PrismaClient({ datasourceUrl: ownerUrl })
const db = new PrismaClient()
const app = createApp(db, randomBytes(32).toString('hex'), false)
const server = app.listen(0, '127.0.0.1')
const users = []
const workspaces = []
const password = randomBytes(18).toString('hex')

try {
  await once(server, 'listening')
  const url = `http://127.0.0.1:${server.address().port}/api`
  async function call(path, status, { method = 'GET', cookie, body, csrf = true } = {}) {
    const headers = { 'Content-Type': 'application/json' }
    if (csrf) headers['X-ResolveIQ-Request'] = '1'
    if (cookie) headers.Cookie = cookie
    const response = await fetch(url + path, { method, headers, body: body && JSON.stringify(body) })
    const data = response.headers.get('content-type')?.includes('application/json') ? await response.json() : undefined
    assert.equal(response.status, status, `${method} ${path}: ${JSON.stringify(data)}`)
    const setCookie = response.headers.get('set-cookie')
    return { data, setCookie, cookie: setCookie?.split(';')[0] }
  }

  async function register(displayName) {
    const email = `integration-${randomUUID()}@example.test`
    const result = await call('/auth/register', 201, { method: 'POST', body: { displayName, email, password } })
    const user = result.data.user
    users.push(user.id)
    assert.deepEqual(Object.keys(user).sort(), ['displayName', 'email', 'id'])
    assert.match(result.setCookie, /HttpOnly/i)
    assert.match(result.setCookie, /SameSite=Strict/i)
    assert.equal(result.cookie.split('.').length, 3)
    return { ...user, cookie: result.cookie }
  }

  async function createWorkspace(user, name) {
    const { data } = await call('/workspaces', 201, { method: 'POST', cookie: user.cookie, body: { name } })
    workspaces.push(data.workspace.id)
    assert.equal(data.workspace.role, 'ADMIN')
    return '/workspaces/' + data.workspace.id
  }

  await call('/auth/me', 401)
  await call('/auth/register', 403, { method: 'POST', csrf: false })
  await call('/auth/register', 400, {
    method: 'POST', body: { email: 'overlong@example.test', displayName: 'Test', password: 'é'.repeat(37) },
  })
  const alice = await register('Alice')
  const bob = await register('Bob')
  const carol = await register('Carol')
  const stored = await owner.$transaction(async tx => {
    await setContext(tx, 'resolveiq.user_id', alice.id)
    return tx.user.findUniqueOrThrow({ where: { id: alice.id }, select: { passwordHash: true } })
  })
  assert.match(stored.passwordHash, /^\$2[aby]\$12\$/)
  assert.notEqual(stored.passwordHash, password)
  assert.equal(await db.user.count(), 0)
  assert.equal(await db.session.count(), 0)
  assert.equal(await db.membership.count(), 0)
  await call('/auth/register', 409, {
    method: 'POST', body: { email: alice.email.toUpperCase(), displayName: 'Duplicate', password },
  })
  await call('/auth/login', 401, {
    method: 'POST', body: { email: alice.email, password: 'incorrect password' },
  })
  const login = await call('/auth/login', 200, {
    method: 'POST', body: { email: alice.email.toUpperCase(), password },
  })
  assert.equal((await call('/auth/me', 200, { cookie: login.cookie })).data.user.id, alice.id)

  const a = await createWorkspace(alice, 'Integration Alpha')
  const b = await createWorkspace(bob, 'Integration Beta')
  const list = await call('/workspaces', 200, { cookie: alice.cookie })
  assert.deepEqual(list.data.workspaces.map(workspace => workspace.id), [workspaces[0]])
  await call(b, 404, { cookie: alice.cookie })
  await call(a, 404, { cookie: bob.cookie })
  await call(b + '/settings', 404, { method: 'PATCH', cookie: alice.cookie, body: { timeZone: 'UTC' } })
  await call(a + '/settings', 200, {
    method: 'PATCH', cookie: alice.cookie, body: { timeZone: 'Asia/Kolkata' },
  })
  await call(a + '/members', 201, {
    method: 'POST', cookie: alice.cookie, body: { email: bob.email, role: 'AGENT' },
  })
  await call(a + '/members', 201, {
    method: 'POST', cookie: alice.cookie, body: { email: carol.email, role: 'REPORTER' },
  })
  await call(a + '/members', 409, {
    method: 'POST', cookie: alice.cookie, body: { email: bob.email, role: 'REPORTER' },
  })
  for (const [user, role] of [[bob, 'AGENT'], [carol, 'REPORTER']]) {
    const { data } = await call(a, 200, { cookie: user.cookie })
    assert.equal(data.workspace.role, role)
    assert.equal(data.workspace.timeZone, 'Asia/Kolkata')
    await call(a + '/settings', 403, { method: 'PATCH', cookie: user.cookie, body: { timeZone: 'UTC' } })
    await call(a + '/members', 403, {
      method: 'POST', cookie: user.cookie, body: { email: user.email, role: 'AGENT' },
    })
  }
  assert.equal((await call(b, 200, { cookie: bob.cookie })).data.workspace.role, 'ADMIN')
  await call(b + '/settings', 200, { method: 'PATCH', cookie: bob.cookie, body: { timeZone: 'Europe/Paris' } })
  await call(b, 404, { cookie: carol.cookie })

  const logout = await call('/auth/logout', 204, { method: 'POST', cookie: login.cookie })
  assert.match(logout.setCookie, /resolveiq_session=;/)
  await call('/auth/me', 401, { cookie: login.cookie })
  await call('/auth/me', 200, { cookie: alice.cookie })
  console.log('PASS: registration, login, logout and session revocation; workspace isolation; Admin, Agent and Reporter permissions.')
} finally {
  try {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    for (const id of workspaces) {
      await withWorkspace(owner, id, tx => tx.organization.delete({ where: { id } }))
    }
    for (const id of users) {
      await owner.$transaction(async tx => {
        await setContext(tx, 'resolveiq.user_id', id)
        await tx.user.delete({ where: { id } })
      })
    }
  } finally {
    await Promise.all([db.$disconnect(), owner.$disconnect()])
  }
}
