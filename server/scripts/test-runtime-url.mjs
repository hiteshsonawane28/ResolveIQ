import assert from 'node:assert/strict'
import test from 'node:test'
import { validateRuntimeDatabaseUrl } from '../src/db/runtime-url.ts'

import { validateHostedMigration } from './migrate-hosted-db.mjs'
import target from '../config/hosted-db-target.json' with { type: 'json' }

const host = 'ep-broad-feather-biavx5f2-pooler.ap-southeast-1.aws.neon.tech'
const password = 'fixture@:/?#%é'
const encodedPassword = encodeURIComponent(password)
const tls = 'sslmode=require&sslaccept=strict'
const approved = `postgresql://resolveiq_app:${encodedPassword}@${host}/neondb?${tls}`

function production(value) {
  validateRuntimeDatabaseUrl({ NODE_ENV: 'production', DATABASE_URL: value })
}

test('production accepts the pinned pooled endpoint with an encoded password', () => {
  assert.doesNotThrow(() => production(approved))
})

test('accepts the postgres alias, explicit default port, and approved optional parameters', () => {
  const value = approved
    .replace('postgresql:', 'postgres:')
    .replace(host, host + ':5432')
    .replace(tls, 'sslaccept=strict&channel_binding=require&sslmode=require&connection_limit=2')
  assert.doesNotThrow(() => production(value))
})

test('explicit hosted mode validates even when NODE_ENV is development', () => {
  const env = { NODE_ENV: 'development', RESOLVEIQ_HOSTED_RUNTIME: '1' }
  assert.doesNotThrow(() => validateRuntimeDatabaseUrl({ ...env, DATABASE_URL: approved }))
  assert.throws(() => validateRuntimeDatabaseUrl(env), /valid PostgreSQL URL/)
})

test('production validation cannot be disabled with the hosted flag', () => {
  assert.throws(() => validateRuntimeDatabaseUrl({
    NODE_ENV: 'production', RESOLVEIQ_HOSTED_RUNTIME: '0', DATABASE_URL: 'invalid',
  }), /valid PostgreSQL URL/)
})

test('the pinned direct and pooled URLs target the same rehearsal compute and database', () => {
  const directUrl = `postgresql://resolveiq_migrate:${encodedPassword}@${target.directHostname}/${target.database}?${tls}`
  assert.ok(validateHostedMigration({
    RESOLVEIQ_HOSTED_MIGRATION: '1',
    RESOLVEIQ_HOSTED_DB_HOST: target.directHostname,
    RESOLVEIQ_HOSTED_DB_NAME: target.database,
    DIRECT_URL: directUrl,
  }) === directUrl)
  assert.equal(target.directHostname.replace('.', '-pooler.'), host)
  assert.equal(target.database, 'neondb')
  assert.doesNotThrow(() => production(approved))
})

for (const value of ['', 'true', '01', ' 1 ', 'TRUE']) {
  test(`rejects malformed hosted mode ${JSON.stringify(value)}`, () => {
    assert.throws(() => validateRuntimeDatabaseUrl({
      RESOLVEIQ_HOSTED_RUNTIME: value, DATABASE_URL: approved,
    }), /must be 0 or 1/)
  })
}

for (const value of ['', 'Production', 'prod', ' production ', 'TEST']) {
  test(`rejects unsupported NODE_ENV ${JSON.stringify(value)}`, () => {
    assert.throws(() => validateRuntimeDatabaseUrl({
      NODE_ENV: value, DATABASE_URL: approved,
    }), /must be development, test, or production/)
  })
}

test('explicitly disabled hosted mode preserves local behavior', () => {
  assert.doesNotThrow(() => validateRuntimeDatabaseUrl({
    NODE_ENV: 'development', RESOLVEIQ_HOSTED_RUNTIME: '0',
  }))
})

test('local development and test mode retain their existing URL handling', () => {
  assert.doesNotThrow(() => validateRuntimeDatabaseUrl({}))
  assert.doesNotThrow(() => validateRuntimeDatabaseUrl({
    NODE_ENV: 'development', DATABASE_URL: 'postgresql://local:fixture@127.0.0.1:55433/local_db',
  }))
  assert.doesNotThrow(() => validateRuntimeDatabaseUrl({ NODE_ENV: 'test', DATABASE_URL: '' }))
})

for (const [name, value, message] of [
  ['missing runtime URL', undefined, /valid PostgreSQL URL/],
  ['malformed URL', 'postgresql://[', /valid PostgreSQL URL/],
  ['wrong scheme', approved.replace('postgresql:', 'https:'), /valid PostgreSQL URL/],
  ['direct Neon endpoint', approved.replace('-pooler.', '.'), /approved pooled endpoint/],
  ['different Neon pooler', approved.replace(host, 'ep-other-pooler.ap-southeast-1.aws.neon.tech'), /approved pooled endpoint/],
  ['hostname suffix spoof', approved.replace(host, host + '.invalid'), /approved pooled endpoint/],
  ['localhost', approved.replace(host, 'localhost'), /approved pooled endpoint/],
  ['loopback IPv4', approved.replace(host, '127.0.0.1'), /approved pooled endpoint/],
  ['private IPv4', approved.replace(host, '192.168.0.2'), /approved pooled endpoint/],
  ['loopback IPv6', approved.replace(host, '[::1]'), /approved pooled endpoint/],
  ['wrong port', approved.replace(host, host + ':55433'), /approved pooled endpoint/],
  ['wrong database', approved.replace('/neondb', '/other'), /approved pooled endpoint/],
  ['migration username', approved.replace('resolveiq_app', 'resolveiq_migrate'), /runtime role/],
  ['missing password', approved.replace(':' + encodedPassword, ''), /runtime role/],
  ['unescaped delimiter', approved.replace('%40', '@'), /canonical connection format/],
  ['invalid percent escape', approved.replace(encodedPassword, 'bad%zz'), /URL-encoded password/],
  ['invalid UTF-8 escape', approved.replace(encodedPassword, '%FF'), /invalid password encoding/],
  ['encoded control character', approved.replace(encodedPassword, 'bad%00'), /invalid password encoding/],
  ['missing sslmode', approved.replace('sslmode=require&', ''), /strict certificate verification/],
  ['missing sslaccept', approved.replace('&sslaccept=strict', ''), /strict certificate verification/],
  ['relaxed TLS mode', approved.replace('sslmode=require', 'sslmode=prefer'), /strict certificate verification/],
  ['unsupported TLS mode', approved.replace('sslmode=require', 'sslmode=verify-full'), /strict certificate verification/],
  ['relaxed certificate checks', approved.replace('sslaccept=strict', 'sslaccept=accept_invalid_certs'), /strict certificate verification/],
  ['duplicate TLS option', approved + '&sslmode=require', /repeat connection parameters/],
  ['conflicting TLS option', approved + '&sslaccept=accept_invalid_certs', /repeat connection parameters/],
  ['case-variant TLS duplicate', approved + '&SSLMODE=disable', /unsupported connection option/],
  ['uppercase TLS key', approved.replace('sslmode', 'SSLMODE'), /unsupported connection option/],
  ['different pooler region', approved.replace('ap-southeast-1', 'us-east-2'), /approved pooled endpoint/],
  ['duplicate encoded option', approved + '&ssl%6dode=disable', /repeat connection parameters/],
  ['duplicate connection limit', approved + '&connection_limit=2&connection_limit=3', /repeat connection parameters/],
  ['host override', approved + '&host=%2Ftmp', /unsupported connection option/],
  ['session options override', approved + '&options=fixture-marker', /unsupported connection option/],
  ['weaker channel binding', approved + '&channel_binding=disable', /invalid channel-binding option/],
  ['zero connection limit', approved + '&connection_limit=0', /invalid connection limit/],
  ['overflowing connection limit', approved + '&connection_limit=9007199254740992', /invalid connection limit/],
  ['fragment', approved + '#', /canonical connection format/],
  ['whitespace normalization', '\t' + approved, /canonical connection format/],
  ['encoded query name', approved.replace('sslmode', 'ssl%6dode'), /canonical connection format/],
]) {
  test(`production rejects ${name} without exposing URL components`, () => {
    assert.throws(() => production(value), error => {
      assert.match(error.message, message)
      assert.ok(!/postgres(?:ql)?:\/\/|resolveiq_app|resolveiq_migrate|fixture|sslmode=|sslaccept=/.test(error.stack))
      assert.ok(!error.stack.includes(encodedPassword))
      return true
    })
  })
}
