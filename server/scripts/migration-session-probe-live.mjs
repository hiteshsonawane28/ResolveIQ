import { createHash } from 'node:crypto'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { Socket } from 'node:net'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import target from '../config/hosted-db-target.json' with { type: 'json' }
import {
  prepareProbeEnvironment, runMigrationSessionProbe,
} from './migration-session-probe.mjs'

const checkout = fileURLToPath(new URL('../../', import.meta.url))
const serverDirectory = new URL('../', import.meta.url)
const generatedClient = 'node_modules/.prisma/client/index.js'
const clientRuntime = 'node_modules/@prisma/client/runtime/library.js'
const nativeEngine = 'node_modules/.prisma/client/query_engine-windows.dll.node'
const packageFiles = ['node_modules/@prisma/client/package.json', 'node_modules/.prisma/client/package.json']
const engineRevision = 'c2990dca591cba766e3b7ef5d9e8a84796e47ab7'
const clientVersion = '6.19.3'
// These digests are for the reviewed Windows x64 artifacts at the Step 31 baseline.
const artifacts = new Map([
  [packageFiles[0], '219e507d9671f4d8bcf6161274201015bd97aaaff76eb464b8de7ab624f1beba'],
  [packageFiles[1], 'baffe705dbc1f7d73738265a3a8e78de7d635dec1dc7068ec19fa78cc4ddb406'],
  [generatedClient, '667651a193876c2d02091fae7bdf12499ca081443d3e4daf7d0326e44412a0e3'],
  [clientRuntime, 'abdeb84cf9f11bbfba2ac6a009c94fea8657aa3c35a7975a1c63e71a41b96b05'],
  [nativeEngine, '263946105f428384d2318dc3241b85b1c3dd98fbb1bfac62d3e81f513ab35897'],
])
const maxPasswordBytes = 4096

export function verifyProbeArtifacts(root = checkout, {
  read = readFileSync,
  resolvePath = realpathSync,
  resolveRuntime = from => createRequire(from).resolve('@prisma/client/runtime/library.js'),
  digest = bytes => createHash('sha256').update(bytes).digest('hex'),
} = {}) {
  const canonicalRoot = resolvePath(root)
  let generated
  for (const [relative, expectedDigest] of artifacts) {
    const path = join(canonicalRoot, relative)
    if (resolvePath(path).toLowerCase() !== path.toLowerCase()) {
      throw new Error('Pinned Prisma artifact path rejected.')
    }
    const contents = read(path)
    if (digest(contents) !== expectedDigest) throw new Error('Pinned Prisma artifact rejected.')
    if (packageFiles.includes(relative) && JSON.parse(contents.toString('utf8')).version !== clientVersion) {
      throw new Error('Pinned Prisma version rejected.')
    }
    if (relative === generatedClient) generated = contents.toString('utf8')
  }
  if (!generated?.includes(`"clientVersion": "${clientVersion}"`) ||
      !generated.includes(`"engineVersion": "${engineRevision}"`) ||
      !/"relativeEnvPaths":\s*\{\s*"rootEnvPath": null\s*\}/.test(generated) ||
      resolvePath(resolveRuntime(join(canonicalRoot, generatedClient))).toLowerCase() !==
        join(canonicalRoot, clientRuntime).toLowerCase()) {
    throw new Error('Pinned generated Prisma Client rejected.')
  }
  return {
    client: pathToFileURL(join(canonicalRoot, generatedClient)),
    engine: join(canonicalRoot, nativeEngine),
  }
}

function configuration(password) {
  if (target.database !== 'neondb' || typeof password !== 'string' || !password.trim() ||
      /[\x00-\x1f\x7f\uFEFF]/.test(password) || /^[a-z][a-z0-9+.-]*:\/\//i.test(password.trimStart())) {
    throw new Error('Probe input rejected.')
  }
  const encoded = encodeURIComponent(password).replace(/[!'()*]/g, character =>
    '%' + character.charCodeAt(0).toString(16).toUpperCase(),
  )
  return {
    RESOLVEIQ_HOSTED_MIGRATION: '1',
    RESOLVEIQ_HOSTED_DB_HOST: target.directHostname,
    RESOLVEIQ_HOSTED_DB_NAME: target.database,
    DIRECT_URL: `postgresql://resolveiq_migrate:${encoded}@${target.directHostname}/neondb?sslmode=require&sslaccept=strict`,
  }
}

const frameStart = 'RIQ1'
const frameRun = 'RUN!'
const headerBytes = 8
const frameOverhead = headerBytes + frameRun.length
const metadataFields = [
  'database_name', 'session_role', 'effective_role', 'search_path', 'current_schema',
  'effective_schemas', 'server_version', 'server_version_num', 'read_only',
]

async function readRunFrame(input) {
  const bytes = Buffer.alloc(maxPasswordBytes + frameOverhead)
  let received = 0
  try {
    for await (const chunk of input) {
      if (!Buffer.isBuffer(chunk)) throw new Error('Probe input rejected.')
      try {
        if (received + chunk.length > bytes.length) throw new Error('Probe input rejected.')
        chunk.copy(bytes, received)
        received += chunk.length
      } finally {
        chunk.fill(0)
      }
    }
    if (received < frameOverhead || bytes.toString('ascii', 0, 4) !== frameStart ||
        bytes.subarray(0, 4).some(b => b > 127)) throw new Error('Probe input rejected.')
    const length = bytes.readUInt32BE(4)
    const marker = headerBytes + length
    if (length === 0 || length > maxPasswordBytes || received !== length + frameOverhead ||
        !bytes.subarray(marker, received).equals(Buffer.from(frameRun))) {
      throw new Error('Probe input rejected.')
    }
    return configuration(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
      .decode(bytes.subarray(headerBytes, marker)))
  } finally {
    bytes.fill(0)
  }
}

function requireExactMetadata(client) {
  return {
    $transaction(callback, limits) {
      return client.$transaction(tx => callback({
        $executeRaw: tx.$executeRaw.bind(tx),
        async $queryRaw(...query) {
          const rows = await tx.$queryRaw(...query)
          if (!Array.isArray(rows) || rows.length !== 1 || !rows[0] ||
              Object.keys(rows[0]).length !== metadataFields.length ||
              !metadataFields.every(field => Object.hasOwn(rows[0], field))) {
            throw new Error('Unexpected metadata fields.')
          }
          return rows
        },
      }), limits)
    },
    $disconnect: client.$disconnect.bind(client),
  }
}

export async function runFixedProbeWorker({
  args, input, directory = serverDirectory, verifyBeforeLoad, importClient,
}) {
  let env
  try {
    if (args.length !== 0) return { error: 'preflight rejected' }
    env = await readRunFrame(input)
    return await runMigrationSessionProbe({
      args, env, serverDirectory: directory, loadClient: async () => {
        const paths = verifyBeforeLoad()
        const { Prisma, PrismaClient } = await importClient(paths)
        return { Prisma, PrismaClient: class {
          constructor(options) { return requireExactMetadata(new PrismaClient(options)) }
        } }
      },
    })
  } catch {
    return { error: 'preflight rejected' }
  } finally {
    if (env) env.DIRECT_URL = undefined
  }
}

function verifyLocalConfiguration(args) {
  prepareProbeEnvironment(args, configuration('synthetic-preflight'), serverDirectory)
  if (['node_modules/.prisma/client/.env', 'node_modules/@prisma/client/.env']
    .some(path => existsSync(join(checkout, path)))) throw new Error('Local configuration rejected.')
}

export function validateProbeInvocation(args, execArgs) {
  if (args.length || execArgs.length) throw new Error('Probe invocation rejected.')
}

export function prepareProbeReadiness(runtimeVersion, preflight, reportReady) {
  if (runtimeVersion !== 'v22.24.0') throw new Error('Probe host or input rejected.')
  if (preflight() !== runtimeVersion) throw new Error('Probe executable rejected.')
  reportReady()
}

function preflight(args) {
  validateProbeInvocation(args, process.execArgv)
  if (
      process.platform !== 'win32' || process.arch !== 'x64' ||
      !(process.stdin instanceof Socket) || process.stdin.isTTY || process.stdin.remoteAddress !== undefined ||
      realpathSync(process.cwd()).toLowerCase() !== realpathSync(fileURLToPath(serverDirectory)).toLowerCase() ||
      Object.keys(process.env).some(key => key.toUpperCase() !== 'SYSTEMROOT')) {
    throw new Error('Probe host or input rejected.')
  }

  // The supported launcher verifies the Windows ACLs before invoking this entry point.
  // A source checkout without the operator-provisioned manifest is never live-capable.
  const manifest = JSON.parse(readFileSync(join(checkout, 'probe-trust.json'), 'utf8'))
  const executable = realpathSync(process.execPath)
  if (executable.toLowerCase() !== join(realpathSync(checkout), 'node.exe').toLowerCase() ||
      !/^[a-f0-9]{64}$/.test(manifest.nodeSha256) ||
      createHash('sha256').update(readFileSync(executable)).digest('hex') !== manifest.nodeSha256) {
    throw new Error('Probe executable rejected.')
  }
  verifyLocalConfiguration(args)
  verifyProbeArtifacts()
  return manifest.nodeVersion
}

async function main() {
  const args = process.argv.slice(2)
  prepareProbeReadiness(process.version, () => preflight(args), () => {
    process.stdout.write('RIQ-PROBE-READY-1\n')
  })
  const inputDeadline = setTimeout(() => process.stdin.destroy(), 90_000)
  try {
    const result = await runFixedProbeWorker({
      args, input: process.stdin,
      verifyBeforeLoad: () => {
        clearTimeout(inputDeadline)
        verifyLocalConfiguration(args)
        return verifyProbeArtifacts()
      },
      importClient: async paths => {
        process.env.PRISMA_QUERY_ENGINE_LIBRARY = paths.engine
        return (await import(paths.client.href)).default
      },
    })
    process.exitCode = result.error ? 1 : 0
    process.stdout.write(JSON.stringify(result) + '\n')
  } finally {
    clearTimeout(inputDeadline)
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    await main()
  } catch {
    process.exitCode = 1
    process.stdout.write('{"error":"preflight rejected"}\n')
  }
}
