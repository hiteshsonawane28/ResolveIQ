import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const server = new URL('../', import.meta.url)
const guardedFiles = [
  'dist/index.js',
  'tsconfig.json',
  'config/hosted-db-target.json',
  'src/index.ts',
  'src/db/runtime-url.ts',
  'dist/db/runtime-url.js',
  ...['app', 'origin', 'origin-cookies', 'origin-replay', 'server-lifecycle'].flatMap(name => [`src/${name}.ts`, `dist/${name}.js`]),
]

export function verifyCompiledStartup(entry) {
  const guard = entry.search(/^validateRuntimeDatabaseUrl\(process\.env\);?$/m)
  const prisma = entry.search(/\bnew PrismaClient\s*\(/)
  const listener = entry.search(/\bserver\.listen\s*\(/)
  if (guard < 0 || prisma <= guard || listener <= prisma ||
      !/\bimport\s*\{\s*validateRuntimeDatabaseUrl\s*\}\s*from\s*['"]\.\/db\/runtime-url\.js['"]/.test(entry)) {
    throw new Error('Compiled startup is missing its database guard or calls it too late.')
  }
}

export function checkRuntimeBuild(mode, root = server) {
  const files = guardedFiles.map(path => readFileSync(new URL(path, root)))
  const [entry] = files
  verifyCompiledStartup(entry.toString('utf8'))
  const fingerprint = JSON.stringify(Object.fromEntries(guardedFiles.map((path, index) => [
    path, createHash('sha256').update(files[index]).digest('hex'),
  ]))) + '\n'
  const buildRecord = new URL('dist/runtime-build.json', root)
  if (mode === '--record') {
    writeFileSync(buildRecord, fingerprint)
  } else if (readFileSync(buildRecord, 'utf8') !== fingerprint) {
    throw new Error('Compiled runtime startup is stale.')
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    if (process.argv.length > 3 || (process.argv[2] && process.argv[2] !== '--record')) {
      throw new Error('Unsupported build verification option.')
    }
    checkRuntimeBuild(process.argv[2])
  } catch {
    console.error('Server build verification failed. Rebuild with npm run build -w server before starting.')
    process.exitCode = 1
  }
}
