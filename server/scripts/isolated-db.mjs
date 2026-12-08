import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseEnv } from 'node:util'
import { PrismaClient } from '@prisma/client'

const credentialDirectory = resolve(
  fileURLToPath(new URL('../../', import.meta.url)),
  process.env.RESOLVEIQ_ISOLATED_CREDENTIALS_DIR || '.local-postgres/credentials',
)
const database = 'resolveiq_stage3'
const marker = 'ResolveIQ Stage 3 isolated development: 5b98362f-3ebe-401e-9e65-b3b62335cf70'
const files = Object.freeze({
  resolveiq_app: 'resolveiq-app.env',
  resolveiq_migrate: 'resolveiq-migrate.env',
})

export function validateIsolatedUrl(value, role) {
  const url = URL.parse(value ?? '')
  if (!Object.hasOwn(files, role) || !url ||
      url.protocol !== 'postgresql:' || url.hostname !== '127.0.0.1' || url.port !== '55433' ||
      url.pathname !== '/' + database || url.username !== role || !url.password || url.search || url.hash) {
    throw new Error('Database target rejected. Expected the isolated ResolveIQ database on 127.0.0.1:55433.')
  }
  return url
}

export async function connectIsolated(role, connectionLimit = 1) {
  if (!Object.hasOwn(files, role)) throw new Error('Unknown isolated database role.')
  const config = parseEnv(readFileSync(resolve(credentialDirectory, files[role]), 'utf8'))
  const url = validateIsolatedUrl(config.DATABASE_URL, role)
  url.searchParams.set('connection_limit', String(connectionLimit))
  url.searchParams.set('connect_timeout', '5')
  const datasourceUrl = url.href
  const client = new PrismaClient({ datasourceUrl })
  try {
    const [identity] = await client.$queryRaw`
      SELECT current_database() AS database, current_user AS role,
             host(inet_server_addr()) AS host, inet_server_port() AS port,
             pg_catalog.shobj_description(d.oid, 'pg_database') AS marker,
             NOT (r.rolsuper OR r.rolbypassrls OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication) AS restricted,
             current_setting('server_version_num') AS version
      FROM pg_catalog.pg_database d
      JOIN pg_catalog.pg_roles r ON r.rolname = current_user
      WHERE d.datname = current_database()
    `
    if (identity?.database !== database || identity.role !== role || identity.host !== '127.0.0.1' ||
        identity.port !== 55433 || identity.marker !== marker || !identity.restricted || identity.version !== '180007') {
      throw new Error('Isolated database identity or role check failed.')
    }
    return { client, datasourceUrl }
  } catch {
    await client.$disconnect()
    throw new Error('Could not verify the isolated ResolveIQ database and restricted role on 127.0.0.1:55433.')
  }
}

export async function connectIsolatedFixtureDatabases(connectionLimit = 1) {
  const { client: db } = await connectIsolated('resolveiq_app', connectionLimit)
  try {
    const { client: owner } = await connectIsolated('resolveiq_migrate')
    return { db, owner }
  } catch (error) {
    await db.$disconnect()
    throw error
  }
}
