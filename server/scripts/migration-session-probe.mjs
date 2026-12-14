import approvedTarget from '../config/hosted-db-target.json' with { type: 'json' }
import { hasLocalConfig, validateHostedMigration } from './migrate-hosted-db.mjs'

const expectedRole = 'resolveiq_migrate'
const expectedClientVersion = '6.19.3'
const allowedSearchPaths = new Set([
  'public', '"public"', '"$user", public', 'pg_catalog, public', 'pg_catalog, "public"',
])
const workerFailures = new Set([
  'preflight rejected', 'initialization failed', 'client version rejected',
  'read-only probe failed', 'disconnect failed',
])

export function prepareProbeEnvironment(args, env, serverDirectory) {
  if (args.length !== 0) throw new Error('Probe arguments are not accepted.')
  const databaseUrl = validateHostedMigration(env)
  if (hasLocalConfig(serverDirectory)) throw new Error('Local Prisma configuration is not allowed.')

  const workerEnv = { DATABASE_URL: databaseUrl, CHECKPOINT_DISABLE: '1' }
  for (const key of ['SystemRoot', 'TEMP', 'TMP', 'TMPDIR']) {
    if (env[key]) workerEnv[key] = env[key]
  }
  return workerEnv
}

function validateMetadata(rows) {
  if (!Array.isArray(rows) || rows.length !== 1) throw new Error('Unexpected row count.')
  const [row] = rows
  if (row?.database_name !== approvedTarget.database ||
      row?.session_role !== expectedRole || row?.effective_role !== expectedRole) {
    throw new Error('Unexpected session identity.')
  }

  const version = row.server_version_num
  if (!Number.isInteger(version) || Math.floor(version / 10000) !== 18) {
    throw new Error('Unexpected PostgreSQL major version.')
  }
  const safeVersion = '18.' + (version % 10000)
  if (typeof row.server_version !== 'string' ||
      (row.server_version !== safeVersion && !row.server_version.startsWith(safeVersion + ' '))) {
    throw new Error('Unexpected PostgreSQL version.')
  }

  const schemas = row.effective_schemas
  if (row.read_only !== true || row.current_schema !== 'public' ||
      !Array.isArray(schemas) || schemas.length !== 2 ||
      schemas[0] !== 'pg_catalog' || schemas[1] !== 'public' ||
      !allowedSearchPaths.has(row.search_path)) {
    throw new Error('Unexpected schema resolution or transaction mode.')
  }

  return {
    database_name: row.database_name,
    session_role: row.session_role,
    effective_role: row.effective_role,
    search_path: row.search_path,
    current_schema: row.current_schema,
    effective_schemas: ['pg_catalog', 'public'],
    server_version: safeVersion,
    server_version_num: version,
    read_only: true,
  }
}

// The mock and live workers each call this shared probe with their own injected client loader.
export async function runMigrationSessionProbe({ args, env, serverDirectory, loadClient }) {
  let workerEnv
  try {
    workerEnv = prepareProbeEnvironment(args, env, serverDirectory)
  } catch {
    return { error: 'preflight rejected' }
  }

  let client
  try {
    const { Prisma, PrismaClient } = await loadClient()
    if (Prisma?.prismaVersion?.client !== expectedClientVersion) {
      return { error: 'client version rejected' }
    }
    client = new PrismaClient({ datasourceUrl: workerEnv.DATABASE_URL, log: [] })
  } catch {
    return { error: 'initialization failed' }
  }

  let result
  try {
    const rows = await client.$transaction(async tx => {
      await tx.$executeRaw`SET TRANSACTION READ ONLY`
      return tx.$queryRaw`
        SELECT
          pg_catalog.current_database()::text AS database_name,
          session_user::text AS session_role,
          current_user::text AS effective_role,
          pg_catalog.current_setting('search_path') AS search_path,
          pg_catalog.current_schema()::text AS current_schema,
          pg_catalog.to_json(pg_catalog.current_schemas(true)) AS effective_schemas,
          pg_catalog.current_setting('server_version') AS server_version,
          pg_catalog.current_setting('server_version_num')::integer AS server_version_num,
          pg_catalog.current_setting('transaction_read_only') = 'on' AS read_only
      `
    }, { maxWait: 5000, timeout: 10000 })
    result = { row: validateMetadata(rows) }
  } catch {
    result = { error: 'read-only probe failed' }
  } finally {
    try {
      await client.$disconnect()
    } catch {
      result = { error: 'disconnect failed' }
    }
  }
  return result
}

// The supplied launcher must use a fixed child, ignored stdout/stderr, and an IPC result channel.
export function superviseProbeWorker(launch, timeoutMs, terminationMs = 1000) {
  return new Promise(resolve => {
    let child
    try {
      child = launch()
    } catch {
      resolve({ error: 'worker failed' })
      return
    }

    let result
    let timeout
    let termination
    let failure
    let receivedMessage = false

    function receive(message) {
      if (failure) return
      if (receivedMessage) {
        result = undefined
        return
      }
      receivedMessage = true

      if (!message || typeof message !== 'object' || Array.isArray(message) ||
          Object.keys(message).length !== 1) return
      if (Object.hasOwn(message, 'error') && workerFailures.has(message.error)) {
        result = { error: message.error }
        return
      }
      if (!Object.hasOwn(message, 'row')) return
      try {
        result = { row: validateMetadata([message.row]) }
      } catch {
        result = undefined
      }
    }

    function close(code, signal) {
      clearTimeout(timeout)
      clearTimeout(termination)
      child.off('message', receive)
      child.off('error', fail)
      resolve(failure ? { error: failure } :
        code === 0 && !signal && result ? result : { error: 'worker failed' })
    }

    function stop(reason) {
      if (failure) return
      failure = reason
      result = undefined
      clearTimeout(timeout)
      // Report the failure at the deadline, but retain supervision until close.
      termination = setTimeout(() => {
        resolve({ error: 'worker termination unconfirmed' })
      }, terminationMs)
      try {
        child.kill('SIGKILL')
      } catch {
        // Neither a failed kill nor a signal request is evidence of exit.
      }
    }

    function fail() {
      stop('worker failed')
    }

    child.on('message', receive)
    child.once('close', close)
    child.on('error', fail)
    timeout = setTimeout(() => stop('worker timed out'), timeoutMs)
  })
}
