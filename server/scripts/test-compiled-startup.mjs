import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { createContext, SourceTextModule, SyntheticModule } from 'node:vm'
import { checkRuntimeBuild, verifyCompiledStartup } from './verify-runtime-build.mjs'
import target from '../config/hosted-db-target.json' with { type: 'json' }

const root = new URL('../', import.meta.url)
const compiledEntry = new URL('dist/index.js', root)
const compiledValidator = new URL('dist/db/runtime-url.js', root)
const targetFile = new URL('config/hosted-db-target.json', root)
const approvedHost = target.directHostname.replace('.', '-pooler.')
const approvedUrl = `postgresql://resolveiq_app:synthetic@${approvedHost}/${target.database}?sslmode=require&sslaccept=strict`

async function evaluateStartup(env, calls) {
  const context = createContext({ URL, process: { env, on() {} } })
  function stub(exports) {
    return new SyntheticModule(Object.keys(exports), function () {
      for (const [key, value] of Object.entries(exports)) this.setExport(key, value)
    }, { context })
  }

  // Evaluate built modules in a VM with no real Prisma, HTTP, AI, or process environment.
  const validator = new SourceTextModule(readFileSync(compiledValidator, 'utf8'), {
    context,
    initializeImportMeta(meta) { meta.url = compiledValidator.href },
  })
  await validator.link(specifier => {
    assert.equal(specifier, 'node:fs')
    return stub({
      readFileSync(file, encoding) {
        assert.equal(file.href, targetFile.href)
        return readFileSync(targetFile, encoding)
      },
    })
  })
  await validator.evaluate()

  const modules = {
    './db/runtime-url.js': {
      validateRuntimeDatabaseUrl(options) {
        calls.push('validate')
        validator.namespace.validateRuntimeDatabaseUrl(options)
      },
    },
    '@prisma/client': { PrismaClient: class {
      constructor(options) {
        calls.push(options?.datasourceUrl ?? 'prisma')
      }
    } },
    'node:http': { createServer: () => ({ on() {}, listen() { calls.push('listen') } }) },
    './app.js': { createApp() {} },
    './ai/triage-runtime.js': { readTriageRuntime: () => null },
    './ai/errors.js': { AiProviderError: Error },
    './server-lifecycle.js': { readListenOptions: () => ({ host: '127.0.0.1', port: 3001 }), createShutdown() {} },
  }
  const entry = new SourceTextModule(readFileSync(compiledEntry, 'utf8'), { context })
  await entry.link(specifier => {
    assert.ok(Object.hasOwn(modules, specifier))
    return stub(modules[specifier])
  })
  await entry.evaluate()
}

test('compiled production startup validates before initializing Prisma and listening', async () => {
  checkRuntimeBuild()
  const calls = []
  await evaluateStartup({ NODE_ENV: 'production', DATABASE_URL: approvedUrl }, calls)
  assert.deepEqual(calls, ['validate', 'prisma',
    approvedUrl + '&connection_limit=1&connect_timeout=2&pool_timeout=1&socket_timeout=2', 'listen'])
})

test('compiled production startup rejects an invalid URL before initializing Prisma or listening', async () => {
  const calls = []
  await assert.rejects(evaluateStartup({
    NODE_ENV: 'production', DATABASE_URL: approvedUrl.replace('-pooler.', '.'),
  }, calls), /approved pooled endpoint/)
  assert.deepEqual(calls, ['validate'])
})

test('compiled local startup can run with a local URL and hosted mode disabled', async () => {
  const calls = []
  await evaluateStartup({
    NODE_ENV: 'development', RESOLVEIQ_HOSTED_RUNTIME: '0', DATABASE_URL: 'postgresql://local:fixture@localhost/local',
  }, calls)
  assert.deepEqual(calls, ['validate', 'prisma', 'listen'])
})

test('build verification rejects missing or late compiled guards', () => {
  const entry = readFileSync(compiledEntry, 'utf8')
  const invocation = 'validateRuntimeDatabaseUrl(process.env);'
  assert.ok(entry.includes(invocation))
  const unguarded = entry.replace(invocation, '')
  assert.throws(() => verifyCompiledStartup(unguarded), /missing its database guard/)
  assert.throws(() => verifyCompiledStartup(unguarded + '\n' + invocation), /calls it too late/)
})

test('start verification rejects a stale or modified compiled artifact', t => {
  const fixture = mkdtempSync(join(tmpdir(), 'resolveiq-runtime-build-'))
  const fixtureRoot = pathToFileURL(fixture + '/')
  const folders = ['config', 'src', 'src/db', 'dist', 'dist/db']
  const files = [
    'tsconfig.json', 'config/hosted-db-target.json', 'src/index.ts',
    'src/db/runtime-url.ts', 'dist/index.js', 'dist/db/runtime-url.js',
  ]
  for (const folder of folders) mkdirSync(join(fixture, folder))
  for (const file of files) copyFileSync(new URL(file, root), join(fixture, file))
  t.after(() => {
    for (const file of [...files, 'dist/runtime-build.json']) unlinkSync(join(fixture, file))
    for (const folder of folders.reverse()) rmdirSync(join(fixture, folder))
    rmdirSync(fixture)
  })
  checkRuntimeBuild('--record', fixtureRoot)
  checkRuntimeBuild(undefined, fixtureRoot)
  writeFileSync(join(fixture, 'src/index.ts'), '// Newer source\n')
  assert.throws(() => checkRuntimeBuild(undefined, fixtureRoot), /stale/)
  copyFileSync(new URL('src/index.ts', root), join(fixture, 'src/index.ts'))
  writeFileSync(join(fixture, 'dist/db/runtime-url.js'), '// Replaced compiled validator\n')
  assert.throws(() => checkRuntimeBuild(undefined, fixtureRoot), /stale/)
})
