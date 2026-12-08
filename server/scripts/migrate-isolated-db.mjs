import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { connectIsolated } from './isolated-db.mjs'

const operation = process.argv[2]
if (!['deploy', 'status'].includes(operation) || process.argv.length !== 3) {
  throw new Error('Specify only deploy or status for the isolated database.')
}
const { client, datasourceUrl } = await connectIsolated('resolveiq_migrate')
await client.$disconnect()

const prisma = fileURLToPath(new URL('../../node_modules/prisma/build/index.js', import.meta.url))
const schema = fileURLToPath(new URL('../prisma/schema.prisma', import.meta.url))
const env = { DATABASE_URL: datasourceUrl, CHECKPOINT_DISABLE: '1' }
for (const key of ['SystemRoot', 'Path', 'TEMP', 'TMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA']) {
  if (process.env[key]) env[key] = process.env[key]
}
const result = spawnSync(process.execPath, [prisma, 'migrate', operation, '--schema', schema], {
  cwd: new URL('..', import.meta.url),
  env,
  stdio: 'inherit',
  windowsHide: true,
})
if (result.error || result.status === null) throw new Error('Could not run the isolated Prisma command.')
process.exitCode = result.status
