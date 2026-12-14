import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import target from '../../config/hosted-db-target.json' with { type: 'json' }
import { runMigrationSessionProbe } from '../migration-session-probe.mjs'

export const mockSecret = 'synthetic-probe-fixture%40secret'
export const mockUrl = `postgresql://resolveiq_migrate:${mockSecret}@${target.directHostname}/${target.database}?sslmode=require&sslaccept=strict`
export const mockConfig = {
  RESOLVEIQ_HOSTED_MIGRATION: '1',
  RESOLVEIQ_HOSTED_DB_HOST: target.directHostname,
  RESOLVEIQ_HOSTED_DB_NAME: target.database,
  DIRECT_URL: mockUrl,
}
export const metadata = {
  database_name: target.database,
  session_role: 'resolveiq_migrate',
  effective_role: 'resolveiq_migrate',
  search_path: '"public"',
  current_schema: 'public',
  effective_schemas: ['pg_catalog', 'public'],
  server_version: '18.7',
  server_version_num: 180007,
  read_only: true,
}

export function mockClientLoader(calls, { failure, rows = [metadata], version = '6.19.3' } = {}) {
  return async () => {
    calls.push('load')
    if (failure === 'load') throw new Error(mockUrl)

    class PrismaClient {
      constructor({ datasourceUrl, log }) {
        calls.push('init')
        assert.ok(datasourceUrl === mockUrl)
        assert.deepEqual(log, [])
        if (failure === 'init') throw new Error(mockUrl)
      }

      async $transaction(callback, limits) {
        assert.deepEqual(limits, { maxWait: 5000, timeout: 10000 })
        return callback({
          async $executeRaw(strings, ...values) {
            calls.push('read-only')
            assert.equal(strings.join(''), 'SET TRANSACTION READ ONLY')
            assert.equal(values.length, 0)
            if (failure === 'read-only') throw new Error(mockUrl)
          },
          async $queryRaw(strings, ...values) {
            calls.push('query')
            assert.match(strings.join('').trim(), /^SELECT\s+pg_catalog\.current_database/)
            assert.equal(values.length, 0)
            if (failure === 'query') throw new Error(mockUrl)
            return rows
          },
        })
      }

      async $disconnect() {
        calls.push('disconnect')
        if (failure === 'disconnect') throw new Error(mockUrl)
      }
    }
    return { Prisma: { prismaVersion: { client: version } }, PrismaClient }
  }
}

async function runMockWorker() {
  if (process.argv.length !== 2) return { error: 'preflight rejected' }
  // Only the test launcher supplies these synthetic variables, on an isolated child.
  const { DATABASE_URL, CHECKPOINT_DISABLE, RESOLVEIQ_PROBE_TEST_CASE } = process.env
  for (const key of ['RESOLVEIQ_PROBE_UNRELATED', 'PGOPTIONS', 'DIRECT_URL', 'DEBUG']) {
    if (Object.hasOwn(process.env, key)) return { error: 'preflight rejected' }
  }
  if (DATABASE_URL !== mockUrl || CHECKPOINT_DISABLE !== '1') return { error: 'preflight rejected' }
  if (RESOLVEIQ_PROBE_TEST_CASE === 'hang') {
    process.send({ ready: true })
    setInterval(() => {}, 1000)
    return
  }
  if (RESOLVEIQ_PROBE_TEST_CASE === 'noisy') {
    process.stdout.write(mockUrl)
    process.stderr.write(mockSecret)
  }
  const failure = RESOLVEIQ_PROBE_TEST_CASE === 'noisy' ? undefined : RESOLVEIQ_PROBE_TEST_CASE
  return runMigrationSessionProbe({
    args: [],
    env: mockConfig,
    serverDirectory: pathToFileURL(process.cwd() + '/'),
    loadClient: mockClientLoader([], { failure }),
  })
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  if (typeof process.send !== 'function') {
    process.exitCode = 1
  } else {
    try {
      const result = await runMockWorker()
      if (result) process.send(result, () => process.disconnect())
    } catch {
      process.send({ error: 'initialization failed' }, () => process.disconnect())
    }
  }
}
