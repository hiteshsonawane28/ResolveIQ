import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after } from 'node:test'
import { pathToFileURL } from 'node:url'
import approvedTarget from '../config/hosted-db-target.json' with { type: 'json' }

// Exercise the real preflight in a disposable checkout independent of local configuration.
const checkout = mkdtempSync(join(tmpdir(), 'resolveiq-hosted-guard-'))
const server = join(checkout, 'server')
const prisma = join(server, 'prisma')
const scripts = join(server, 'scripts')
const wrapper = join(scripts, 'migrate-hosted-db.mjs')
mkdirSync(prisma, { recursive: true })
mkdirSync(scripts)
const configDirectory = join(server, 'config')
const targetFile = join(configDirectory, 'hosted-db-target.json')
mkdirSync(configDirectory)
copyFileSync(new URL('../config/hosted-db-target.json', import.meta.url), targetFile)
copyFileSync(new URL('./migrate-hosted-db.mjs', import.meta.url), wrapper)
function removeCheckout() {
  unlinkSync(wrapper)
  unlinkSync(targetFile)
  for (const path of [scripts, prisma, configDirectory, server, checkout]) rmdirSync(path)
}
const { runHostedMigration, validateHostedMigration } = await import(pathToFileURL(wrapper).href).catch(error => {
  removeCheckout()
  throw error
})
after(removeCheckout)

const { directHostname: host, database } = approvedTarget
const password = 'synthetic-secret%40value'
const tls = 'sslmode=require&sslaccept=strict'
const directUrl = `postgresql://resolveiq_migrate:${password}@${host}/${database}?${tls}`
const approved = {
  RESOLVEIQ_HOSTED_MIGRATION: '1',
  RESOLVEIQ_HOSTED_DB_HOST: host,
  RESOLVEIQ_HOSTED_DB_NAME: database,
  DIRECT_URL: directUrl,
}

function target(value) {
  return { DIRECT_URL: value }
}

function replace(from, to) {
  return target(directUrl.replace(from, to))
}

for (const [description, overrides, error] of [
  ['missing opt-in', { RESOLVEIQ_HOSTED_MIGRATION: undefined }, /opt-in|require RESOLVEIQ_HOSTED_MIGRATION/],
  ['nonexact opt-in', { RESOLVEIQ_HOSTED_MIGRATION: 'true' }, /require RESOLVEIQ_HOSTED_MIGRATION/],
  ['missing expected hostname', { RESOLVEIQ_HOSTED_DB_HOST: undefined }, /explicit direct Neon hostname/],
  ['missing expected database', { RESOLVEIQ_HOSTED_DB_NAME: undefined }, /explicit database name/],
  ['missing direct URL', { DIRECT_URL: undefined, DATABASE_URL: directUrl }, /valid PostgreSQL URL/],
  ['wrong hostname', replace(host, 'ep-other.us-east-2.aws.neon.tech'), /approved host/],
  ['pooler even if allowlisted', {
    ...replace(host, host.replace('.', '-pooler.')),
    RESOLVEIQ_HOSTED_DB_HOST: host.replace('.', '-pooler.'),
  }, /explicit direct Neon hostname/],
  ['wrong database', replace(database, 'wrong_database'), /approved host/],
  ['operator-selected compute from another project', {
    ...replace(host, 'ep-other-project.ap-southeast-1.aws.neon.tech'),
    RESOLVEIQ_HOSTED_DB_HOST: 'ep-other-project.ap-southeast-1.aws.neon.tech',
  }, /pinned rehearsal target/],
  ['operator-selected region', {
    ...replace('ap-southeast-1', 'us-east-2'),
    RESOLVEIQ_HOSTED_DB_HOST: host.replace('ap-southeast-1', 'us-east-2'),
  }, /pinned rehearsal target/],
  ['operator-selected database', {
    ...replace(database, 'wrong_database'),
    RESOLVEIQ_HOSTED_DB_NAME: 'wrong_database',
  }, /pinned rehearsal target/],
  ['wrong username', replace('resolveiq_migrate', 'resolveiq_app'), /migration role/],
  ['wrong protocol', replace('postgresql:', 'https:'), /valid PostgreSQL URL/],
  ['missing TLS settings', replace('?' + tls, ''), /sslmode=require/],
  ['missing strict certificate setting', replace('&sslaccept=strict', ''), /sslaccept=strict/],
  ['weaker TLS setting', replace('strict', 'accept_invalid_certs'), /sslaccept=strict/],
  ['localhost even if allowlisted', { ...replace(host, 'localhost'), RESOLVEIQ_HOSTED_DB_HOST: 'localhost' }, /explicit direct Neon hostname/],
  ['private IP even if allowlisted', { ...replace(host, '192.168.0.5'), RESOLVEIQ_HOSTED_DB_HOST: '192.168.0.5' }, /explicit direct Neon hostname/],
  ['IPv6 loopback', replace(host, '[::1]'), /approved host/],
  ['port 55432', replace(host, host + ':55432'), /approved host/],
  ['port 55433', replace(host, host + ':55433'), /approved host/],
  ['malformed URL', target('postgresql://['), /valid PostgreSQL URL/],
  ['missing username and password', replace(`resolveiq_migrate:${password}@`, ''), /migration role/],
  ['missing password', replace(':' + password, ''), /URL-encoded password/],
  ['missing username', replace('resolveiq_migrate', ''), /migration role/],
  ['malformed percent encoding', replace(password, '%FF'), /password encoding/],
  ['encoded control character', replace(password, '%00'), /password encoding/],
  ['deceptive hostname suffix', {
    ...replace(host, host + '.invalid'),
    RESOLVEIQ_HOSTED_DB_HOST: host + '.invalid',
  }, /explicit direct Neon hostname/],
  ['arbitrary subdomain of neon.tech', {
    ...replace(host, 'dashboard.aws.neon.tech'),
    RESOLVEIQ_HOSTED_DB_HOST: 'dashboard.aws.neon.tech',
  }, /explicit direct Neon hostname/],
  ['duplicate TLS parameter', target(directUrl + '&sslmode=disable'), /exactly once/],
  ['socket override', target(directUrl + '&host=%2Ftmp'), /no other options/],
  ['schema override', target(directUrl + '&schema=other'), /no other options/],
  ['empty fragment', target(directUrl + '#'), /canonical direct connection format/],
  ['normalized path with a parent segment', replace('/' + database, '/other/../' + database), /canonical direct connection format/],
  ['leading whitespace', target(' ' + directUrl), /canonical direct connection format/],
]) {
  test(`rejects ${description} without launching or exposing credentials`, () => {
    let launches = 0
    assert.throws(() => runHostedMigration(['deploy'], { ...approved, ...overrides }, () => { launches++ }), errorValue => {
      assert.match(errorValue.message, error)
      assert.ok(!errorValue.message.includes(password))
      assert.ok(!errorValue.message.includes(decodeURIComponent(password)))
      assert.ok(!errorValue.message.includes('postgresql://'))
      return true
    })
    assert.equal(launches, 0)
  })
}

test('accepts the exact opted-in direct target with strict TLS, offline', () => {
  assert.ok(validateHostedMigration(approved) === directUrl)
})

test('accepts explicit port 5432, an encoded password, and TLS options in either order', () => {
  const alternative = directUrl.replace(host, host + ':5432').replace(tls, 'sslaccept=strict&sslmode=require')
  assert.ok(validateHostedMigration({ ...approved, DIRECT_URL: alternative }) === alternative)
})

test('plans only the selected migration operation with an isolated credential environment', () => {
  for (const operation of ['status', 'deploy']) {
    let calls = 0
    const message = runHostedMigration([operation], {
      ...approved,
      DATABASE_URL: 'pooled-runtime-url',
      NODE_OPTIONS: 'unexpected-option',
      PRISMA_SCHEMA_ENGINE_BINARY: 'unexpected-engine',
      PGPASSWORD: 'unexpected-password',
    }, (command, childEnv) => {
      calls++
      assert.equal(command, operation)
      assert.deepEqual(Object.keys(childEnv).sort(), ['CHECKPOINT_DISABLE', 'DATABASE_URL'])
      assert.ok(childEnv.DATABASE_URL === directUrl)
      assert.equal(childEnv.CHECKPOINT_DISABLE, '1')
      return 'success'
    })
    assert.equal(calls, 1)
    assert.equal(message, 'Hosted Prisma command completed successfully.')
  }
})

test('rejects unsupported commands and extra arguments before launch', () => {
  for (const args of [[], ['dev'], ['reset'], ['deploy', '--schema=unexpected'], ['status; deploy']]) {
    assert.throws(() => runHostedMigration(args, approved, () => assert.fail('Unexpected launch')), /only deploy or status/)
  }
})

for (const name of ['prisma.config', 'Prisma.Config', 'prisma.config.mjs', '.env', '.config']) {
  test(`refuses ${name} in the temporary checkout before reaching the launcher`, t => {
    const config = join(server, name)
    if (name === 'prisma.config.mjs' || name === '.env') {
      writeFileSync(config, '')
      t.after(() => unlinkSync(config))
    } else {
      mkdirSync(config)
      const index = join(config, 'index.mjs')
      writeFileSync(index, 'throw new Error("Config fixture must never execute")\n')
      t.after(() => {
        unlinkSync(index)
        rmdirSync(config)
      })
    }

    let launches = 0
    assert.throws(() => runHostedMigration(['status'], approved, () => {
      launches++
      return 'success'
    }), /without auto-loaded Prisma config or \.env files/)
    assert.equal(launches, 0)
  })
}

test('returns safe errors for incorrect CLI version, auto-loaded config, and process failure', () => {
  for (const [result, message] of [
    ['wrong-version', /require Prisma CLI 6\.19\.3/],
    ['local-config', /without auto-loaded Prisma config or \.env files/],
    ['failed', /Child output was suppressed/],
  ]) {
    assert.throws(() => runHostedMigration(['status'], approved, () => result), message)
  }
})

test('discards launcher exceptions that contain the connection URL', () => {
  assert.throws(() => runHostedMigration(['status'], approved, () => { throw new Error(directUrl) }), {
    message: 'Could not run the pinned hosted Prisma command.',
  })
})
