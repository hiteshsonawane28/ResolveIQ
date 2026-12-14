import { readFileSync } from 'node:fs'

const targetFile = new URL('../../config/hosted-db-target.json', import.meta.url)

export function validateRuntimeDatabaseUrl(env: NodeJS.ProcessEnv) {
  const { NODE_ENV: nodeEnv, RESOLVEIQ_HOSTED_RUNTIME: hosted } = env
  if (nodeEnv !== undefined && !['development', 'test', 'production'].includes(nodeEnv)) {
    throw new Error('NODE_ENV must be development, test, or production when set.')
  }
  if (hosted !== undefined && hosted !== '0' && hosted !== '1') {
    throw new Error('RESOLVEIQ_HOSTED_RUNTIME must be 0 or 1 when set.')
  }
  if (nodeEnv !== 'production' && hosted !== '1') return

  const { directHostname, database } = JSON.parse(readFileSync(targetFile, 'utf8')) as {
    directHostname: string
    database: string
  }
  const runtimeHostname = directHostname.replace('.', '-pooler.')
  const value = env.DATABASE_URL
  const url = value === undefined ? null : URL.parse(value)
  if (!url || !['postgresql:', 'postgres:'].includes(url.protocol)) {
    throw new Error('Hosted DATABASE_URL must be a valid PostgreSQL URL.')
  }
  if (url.hostname !== runtimeHostname || (url.port && url.port !== '5432') || url.pathname !== '/' + database) {
    throw new Error('Hosted DATABASE_URL must target the approved pooled endpoint and database.')
  }
  if (url.username !== 'resolveiq_app' || !/^(?:[a-z0-9._~-]|%[a-f0-9]{2})+$/i.test(url.password)) {
    throw new Error('Hosted DATABASE_URL must use the runtime role and a URL-encoded password.')
  }

  let password: string
  try {
    password = decodeURIComponent(url.password)
  } catch {
    throw new Error('Hosted DATABASE_URL has invalid password encoding.')
  }
  if (!password.trim() || /[\x00-\x1f\x7f]/.test(password)) {
    throw new Error('Hosted DATABASE_URL has invalid password encoding.')
  }

  const params = url.searchParams
  const seen = new Set<string>()
  for (const [key, option] of params) {
    if (seen.has(key)) throw new Error('Hosted DATABASE_URL must not repeat connection parameters.')
    seen.add(key)

    switch (key) {
      case 'sslmode':
      case 'sslaccept':
        break
      case 'channel_binding':
        if (option !== 'require') throw new Error('Hosted DATABASE_URL has an invalid channel-binding option.')
        break
      case 'connection_limit':
        if (!/^[1-9]\d*$/.test(option) || !Number.isSafeInteger(Number(option))) {
          throw new Error('Hosted DATABASE_URL has an invalid connection limit.')
        }
        break
      default:
        throw new Error('Hosted DATABASE_URL contains an unsupported connection option.')
    }
  }
  if (params.get('sslmode') !== 'require' || params.get('sslaccept') !== 'strict') {
    throw new Error('Hosted DATABASE_URL must require TLS and strict certificate verification.')
  }

  // Reject ambiguous spellings before passing the original URL to Prisma.
  const port = url.port ? ':5432' : ''
  const canonical = `${url.protocol}//resolveiq_app:${url.password}@${runtimeHostname}${port}/${database}?${params}`
  if (value !== canonical) throw new Error('Hosted DATABASE_URL must use the canonical connection format.')
}
