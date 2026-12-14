import { spawnSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'

import approvedTarget from '../config/hosted-db-target.json' with { type: 'json' }

const migrationRole = 'resolveiq_migrate'
const cliVersion = '6.19.3'
const neonHostname = /^ep-[a-z0-9]+(?:-[a-z0-9]+)*(?:\.[a-z0-9]+(?:-[a-z0-9]+)*)+\.neon\.tech$/
const databaseName = /^[a-z_][a-z0-9_]{0,62}$/
const tlsQueries = [
  '?sslmode=require&sslaccept=strict',
  '?sslaccept=strict&sslmode=require',
]

export function validateHostedMigration(env) {
  const {
    RESOLVEIQ_HOSTED_MIGRATION: optIn,
    RESOLVEIQ_HOSTED_DB_HOST: host,
    RESOLVEIQ_HOSTED_DB_NAME: database,
    DIRECT_URL: value,
  } = env

  if (optIn !== '1') throw new Error('Hosted migrations require RESOLVEIQ_HOSTED_MIGRATION=1.')
  if (!host || !neonHostname.test(host) || host.length > 253 ||
      host.split('.').some(label => label.length > 63 || label.split('-').includes('pooler'))) {
    throw new Error('RESOLVEIQ_HOSTED_DB_HOST must be an explicit direct Neon hostname.')
  }
  if (!database || !databaseName.test(database)) {
    throw new Error('RESOLVEIQ_HOSTED_DB_NAME must be a supported explicit database name.')
  }

  if (host !== approvedTarget.directHostname || database !== approvedTarget.database) {
    throw new Error('Migration configuration must match the pinned rehearsal target.')
  }

  const url = typeof value === 'string' ? URL.parse(value) : null
  if (url?.protocol !== 'postgresql:') throw new Error('DIRECT_URL must be a valid PostgreSQL URL.')
  if (url.hostname !== host || (url.port && url.port !== '5432') || url.pathname !== '/' + database) {
    throw new Error('DIRECT_URL does not match the approved host, port, and database.')
  }
  if (url.username !== migrationRole || !/^(?:[a-z0-9._~-]|%[a-f0-9]{2})+$/i.test(url.password)) {
    throw new Error('DIRECT_URL must use the migration role and a URL-encoded password.')
  }
  let password
  try {
    password = decodeURIComponent(url.password)
  } catch {
    throw new Error('DIRECT_URL password encoding is invalid.')
  }
  if (!password.trim() || /[\x00-\x1f\x7f]/.test(password)) {
    throw new Error('DIRECT_URL password encoding is invalid.')
  }
  if (!tlsQueries.includes(url.search)) {
    throw new Error('DIRECT_URL must specify sslmode=require and sslaccept=strict exactly once, with no other options.')
  }

  // Reject spellings that URL.parse may normalize or that a second URL parser may interpret differently.
  const canonical = `postgresql://${migrationRole}:${url.password}@${host}${url.port ? ':5432' : ''}/${database}${url.search}`
  if (value !== canonical) throw new Error('DIRECT_URL must use the canonical direct connection format.')
  return canonical
}

const server = new URL('../', import.meta.url)

export function hasLocalConfig(serverDirectory = server) {
  // Prisma also resolves prisma.config/index.* from an extensionless config directory.
  return [new URL('../', serverDirectory), serverDirectory, new URL('prisma/', serverDirectory)]
    .some(directory => readdirSync(directory)
      .some(name => /^(?:\.env$|\.config$|prisma\.config(?:\.|$))/i.test(name)))
}

function launchPrisma(operation, env) {
  const packageRoot = new URL('../../node_modules/prisma/', import.meta.url)

  const { version } = JSON.parse(readFileSync(new URL('package.json', packageRoot), 'utf8'))
  if (version !== cliVersion) return 'wrong-version'
  const cli = fileURLToPath(new URL('build/index.js', packageRoot))
  const schema = fileURLToPath(new URL('prisma/schema.prisma', server))
  const result = spawnSync(process.execPath, [cli, 'migrate', operation, '--schema', schema], {
    cwd: server,
    env,
    shell: false,
    stdio: 'ignore',
    windowsHide: true,
  })
  return !result.error && result.status === 0 ? 'success' : 'failed'
}

export function runHostedMigration(args, env, launch = launchPrisma) {
  const [operation] = args
  if (args.length !== 1 || !['deploy', 'status'].includes(operation)) {
    throw new Error('Specify only deploy or status for the hosted database.')
  }

  const childEnv = { DATABASE_URL: validateHostedMigration(env), CHECKPOINT_DISABLE: '1' }
  // Forward only OS variables needed for process startup and temporary files.
  for (const key of ['SystemRoot', 'TEMP', 'TMP', 'TMPDIR']) {
    if (env[key]) childEnv[key] = env[key]
  }

  let result
  try {
    result = hasLocalConfig() ? 'local-config' : launch(operation, childEnv)
  } catch {
    // Errors from filesystem or process operations can contain sensitive details.
    throw new Error('Could not run the pinned hosted Prisma command.')
  }

  if (result === 'local-config') throw new Error('Hosted migrations require a checkout without auto-loaded Prisma config or .env files.')
  if (result === 'wrong-version') throw new Error('Hosted migrations require Prisma CLI 6.19.3.')
  if (result !== 'success') throw new Error('Hosted Prisma command failed. Child output was suppressed to protect credentials.')
  return 'Hosted Prisma command completed successfully.'
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    console.log(runHostedMigration(process.argv.slice(2), process.env))
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
