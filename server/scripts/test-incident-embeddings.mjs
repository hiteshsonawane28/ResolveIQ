import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { Prisma } from '@prisma/client'
import { generateIncidentEmbedding, prepareIncidentEmbeddingText } from '../src/ai/embedding-provider.ts'
import { saveIncidentEmbedding, validateIncidentEmbedding } from '../src/ai/incident-embedding.ts'
import { mockEmbeddingProvider } from '../src/ai/mock-embedding-provider.ts'
import { refreshMockIncidentEmbedding } from '../src/ai/mock-incident-embedding.ts'
import { setContext } from '../src/db/context.ts'
import { withWorkspace } from '../src/db/workspace.ts'
import { connectIsolatedFixtureDatabases } from './isolated-db.mjs'

const firstVector = Array.from({ length: 768 }, (_, index) => index === 0 ? 1 : 0)
const nextVector = firstVector.map(value => value * 2)
const fingerprint = 'a'.repeat(64)
const replacementFingerprint = 'b'.repeat(64)

assert.deepEqual(validateIncidentEmbedding(firstVector), firstVector)
for (const invalid of [
  null, [], Array(767).fill(1), Array(769).fill(1), Array(768).fill(0),
  Array(768).fill(Number.NaN), Array(768).fill(Infinity), Array(768).fill(-Infinity),
  Array(768).fill(null), Array(768).fill(Number.MAX_VALUE), Array(768).fill(Number.MIN_VALUE),
]) {
  assert.throws(() => validateIncidentEmbedding(invalid), /incident embedding/i)
}
console.log('PASS: application rejects malformed, non-finite, out-of-range, and zero-norm vectors.')

const { db, owner } = await connectIsolatedFixtureDatabases()
const workspaces = []
const users = []

async function createUser() {
  const id = randomUUID()
  const email = `embedding-test-${id}@example.test`
  await owner.$transaction(async tx => {
    await setContext(tx, 'resolveiq.user_id', id)
    await setContext(tx, 'resolveiq.email', email)
    await tx.user.create({ data: { id, email, displayName: 'Embedding fixture', passwordHash: 'fixture-no-login' } })
  })
  users.push(id)
  return id
}

async function workspace(memberships) {
  const id = randomUUID()
  await withWorkspace(owner, id, async tx => {
    await tx.organization.create({ data: { id, slug: `embedding-test-${id}`, name: 'Embedding fixture' } })
    await tx.membership.createMany({ data: memberships.map(([userId, role]) => ({ organizationId: id, userId, role })) })
  })
  workspaces.push(id)
  return id
}

function scoped(organizationId, userId, work) {
  return withWorkspace(db, organizationId, async tx => {
    await setContext(tx, 'resolveiq.user_id', userId)
    return work(tx)
  })
}

async function incidentKey(organizationId, reporterId) {
  const incident = await scoped(organizationId, reporterId, tx => tx.incident.create({
    data: { organizationId, reporterId, number: 1, title: 'Synthetic incident', description: 'Database fixture' },
  }))
  return { organizationId, incidentId: incident.id, embeddingModel: 'fixture-model', inputFormatVersion: 1 }
}

function insertRaw(tx, key, vector) {
  return tx.$executeRaw`
    INSERT INTO public.incident_embeddings (id, organization_id, incident_id, embedding, embedding_model,
                                           input_format_version, source_text_fingerprint)
    VALUES (${randomUUID()}::uuid, ${key.organizationId}::uuid, ${key.incidentId}::uuid, ${vector},
            ${key.embeddingModel}, ${key.inputFormatVersion}, ${fingerprint})
  `
}

function pgError(code) {
  return error => error.code === 'P2010' && error.meta?.code === code
}

try {
  const admin = await createUser()
  const reporter = await createUser()
  const agent = await createUser()
  const a = await workspace([[admin, 'ADMIN'], [reporter, 'REPORTER']])
  const b = await workspace([[agent, 'AGENT']])
  const keyA = await incidentKey(a, reporter)
  const keyB = await incidentKey(b, agent)
  const save = (key, user) => scoped(key.organizationId, user, tx =>
    saveIncidentEmbedding(tx, key, fingerprint, firstVector))
  const initial = await save(keyA, admin)
  await save(keyB, agent)

  assert.deepEqual(initial.embedding, firstVector)
  const updated = await scoped(a, admin, tx => saveIncidentEmbedding(tx, keyA, replacementFingerprint, nextVector))
  assert.equal(updated.id, initial.id)
  assert.equal(updated.sourceTextFingerprint, replacementFingerprint)
  assert.deepEqual(updated.embedding, nextVector)
  assert.deepEqual(await scoped(a, admin, tx => tx.incidentEmbedding.findMany({ select: { incidentId: true } })),
    [{ incidentId: keyA.incidentId }])
  assert.deepEqual(await scoped(b, agent, tx => tx.incidentEmbedding.findMany({ select: { incidentId: true } })),
    [{ incidentId: keyB.incidentId }])
  assert.equal(await db.incidentEmbedding.count(), 0)
  assert.equal(await scoped(a, reporter, tx => tx.incidentEmbedding.count()), 0)
  assert.equal(await scoped(a, agent, tx => tx.incidentEmbedding.count()), 0)
  assert.equal(await owner.incidentEmbedding.count(), 0)
  assert.equal((await scoped(a, admin, tx => tx.incidentEmbedding.updateMany({
    where: { incidentId: keyB.incidentId }, data: { sourceTextFingerprint: replacementFingerprint },
  }))).count, 0)

  const validSqlVector = Prisma.sql`array_fill(1::real, ARRAY[768])`
  await assert.rejects(scoped(a, reporter, tx => insertRaw(tx, { ...keyA, inputFormatVersion: 2 }, validSqlVector)), pgError('42501'))
  await assert.rejects(scoped(a, admin, tx => insertRaw(tx, { ...keyB, inputFormatVersion: 2 }, validSqlVector)), pgError('42501'))
  await assert.rejects(scoped(a, admin, tx => insertRaw(tx, { ...keyA, incidentId: keyB.incidentId }, validSqlVector)), pgError('23503'))
  await assert.rejects(scoped(a, admin, tx => insertRaw(tx, keyA, validSqlVector)), pgError('23505'))
  await assert.rejects(scoped(a, admin, tx => tx.$executeRaw`
    DELETE FROM public.incident_embeddings WHERE id = ${initial.id}::uuid
  `), pgError('42501'))
  console.log('PASS: Admin and Agent are confined to their own workspaces, Reporter and unscoped reads are denied, and the foreign key, uniqueness, and delete restrictions hold.')

  const malformed = [
    [Prisma.sql`NULL::real[]`, '23502'],
    [Prisma.sql`ARRAY[]::real[]`, '23514'],
    [Prisma.sql`array_fill(1::real, ARRAY[767])`, '23514'],
    [Prisma.sql`array_fill(1::real, ARRAY[769])`, '23514'],
    [Prisma.sql`array_fill(1::real, ARRAY[2,384])`, '23514'],
    [Prisma.sql`array_fill(1::real, ARRAY[768], ARRAY[0])`, '23514'],
    [Prisma.sql`ARRAY[NULL::real] || array_fill(1::real, ARRAY[767])`, '23514'],
    [Prisma.sql`ARRAY['NaN'::real] || array_fill(1::real, ARRAY[767])`, '23514'],
    [Prisma.sql`ARRAY['Infinity'::real] || array_fill(1::real, ARRAY[767])`, '23514'],
    [Prisma.sql`ARRAY['-Infinity'::real] || array_fill(1::real, ARRAY[767])`, '23514'],
    [Prisma.sql`array_fill(0::real, ARRAY[768])`, '23514'],
  ]
  for (const [input, code] of malformed) {
    await assert.rejects(scoped(a, admin, tx => insertRaw(tx, { ...keyA, inputFormatVersion: 3 }, input)), pgError(code))
  }
  console.log('PASS: PostgreSQL rejected all 11 malformed REAL[] values.')

  const originalText = { title: 'Synthetic incident', description: 'Database fixture' }
  const prepared = prepareIncidentEmbeddingText(originalText)
  const approval = { workspaceId: a, incidentId: keyA.incidentId, approvedFingerprint: prepared.sourceTextFingerprint }
  const refresh = (actorId, request = approval) => scoped(request.workspaceId, actorId, tx =>
    refreshMockIncidentEmbedding(tx, actorId, request))
  await scoped(a, admin, async tx => {
    await tx.incidentComment.create({
      data: { organizationId: a, incidentId: keyA.incidentId, authorId: admin, body: 'PRIVATE-NOTE-MARKER', visibility: 'INTERNAL' },
    })
    await tx.incidentEvent.create({
      data: { organizationId: a, incidentId: keyA.incidentId, actorId: admin, type: 'INTERNAL_NOTE_ADDED',
        visibility: 'INTERNAL', details: { marker: 'PRIVATE-EVENT-MARKER' } },
    })
    await tx.incident.update({ where: { id: keyA.incidentId }, data: { resolution: 'CONFIDENTIAL-RESOLUTION-MARKER' } })
  })
  const firstMock = await refresh(admin)
  assert.deepEqual(firstMock, { id: firstMock.id, embeddingModel: mockEmbeddingProvider.model,
    inputFormatVersion: prepared.inputFormatVersion, sourceTextFingerprint: prepared.sourceTextFingerprint, refreshed: true })
  const storedMock = () => scoped(a, admin, tx => tx.incidentEmbedding.findUniqueOrThrow({ where: { id: firstMock.id } }))
  assert.deepEqual(validateIncidentEmbedding((await storedMock()).embedding),
    await generateIncidentEmbedding(mockEmbeddingProvider, prepared.text))
  assert.deepEqual(await refresh(admin), { ...firstMock, refreshed: false })
  await assert.rejects(refresh(reporter), { status: 403 })
  await assert.rejects(refresh(agent), { status: 404 })
  await assert.rejects(refresh(admin, { ...approval, incidentId: keyB.incidentId }), { status: 404 })
  console.log('PASS: mock storage excludes internal notes, private events, and resolution, omits raw vectors from results, and enforces staff and incident scope.')

  const revised = { ...originalText, title: 'Synthetic login failure' }
  await scoped(a, admin, tx => tx.incident.update({
    where: { id: keyA.incidentId }, data: { title: revised.title, version: { increment: 1 } },
  }))
  await assert.rejects(refresh(admin), { status: 409 })
  assert.equal((await storedMock()).sourceTextFingerprint, prepared.sourceTextFingerprint)
  const revisedText = prepareIncidentEmbeddingText(revised)
  const refreshed = await refresh(admin, { ...approval, approvedFingerprint: revisedText.sourceTextFingerprint })
  assert.deepEqual(refreshed, { ...firstMock, sourceTextFingerprint: revisedText.sourceTextFingerprint })
  assert.deepEqual(validateIncidentEmbedding((await storedMock()).embedding),
    await generateIncidentEmbedding(mockEmbeddingProvider, revisedText.text))
  assert.equal(await scoped(a, admin, tx => tx.incidentEmbedding.count({ where: {
    incidentId: keyA.incidentId, embeddingModel: mockEmbeddingProvider.model, inputFormatVersion: prepared.inputFormatVersion,
  } })), 1)
  console.log('PASS: stale text approval is rejected, and fresh approval updates the existing model and format row.')
} finally {
  try {
    for (const id of workspaces) {
      await withWorkspace(owner, id, tx => tx.organization.delete({ where: { id } }))
    }
    for (const id of users) {
      await owner.$transaction(async tx => {
        await setContext(tx, 'resolveiq.user_id', id)
        await tx.user.delete({ where: { id } })
      })
    }
  } finally {
    await Promise.all([db.$disconnect(), owner.$disconnect()])
  }
}
console.log('PASS: both fixture workspaces and their incidents and embeddings were removed by cascade.')
