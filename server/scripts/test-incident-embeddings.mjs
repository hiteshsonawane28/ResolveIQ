import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { Prisma } from '@prisma/client'
import { generateIncidentEmbedding, prepareIncidentEmbeddingText } from '../src/ai/embedding-provider.ts'
import { readCurrentEmbedding, saveIncidentEmbedding, validateIncidentEmbedding } from '../src/ai/incident-embedding.ts'
import { mockEmbeddingProvider } from '../src/ai/mock-embedding-provider.ts'
import { generateMockIncidentEmbedding, prepareMockIncidentEmbedding, storeMockIncidentEmbedding } from '../src/ai/mock-incident-embedding.ts'
import { lockIncident } from '../src/ai/triage-service.ts'
import { setContext } from '../src/db/context.ts'
import { withWorkspace } from '../src/db/workspace.ts'
import { createIncident, findIncident, staffOnly, updateIncident } from '../src/incidents/service.ts'
import { openWorkspace } from '../src/workspace-access.ts'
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

const { db, owner } = await connectIsolatedFixtureDatabases(3)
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
  const incident = await scoped(organizationId, reporterId, async tx =>
    createIncident(tx, await openWorkspace(tx, reporterId, organizationId), {
      title: 'Synthetic incident', description: 'Database fixture',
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
  assert.equal(await scoped(a, admin, tx => tx.incidentEmbedding.count({ where: { incidentId: keyA.incidentId } })), 0)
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
  const snapshotFor = (actorId, request = approval) => scoped(request.workspaceId, actorId, async tx => {
    const scope = await openWorkspace(tx, actorId, request.workspaceId)
    staffOnly(scope)
    const incident = await findIncident(tx, scope, request.incidentId)
    return prepareMockIncidentEmbedding(incident, request.approvedFingerprint)
  })
  const persist = (actorId, snapshot, vector) => scoped(snapshot.key.organizationId, actorId, async tx => {
    const scope = await openWorkspace(tx, actorId, snapshot.key.organizationId)
    const incident = await lockIncident(tx, scope, snapshot.key.incidentId)
    return storeMockIncidentEmbedding(tx, incident, snapshot, vector)
  })
  const refresh = async (actorId, request = approval, embed) => {
    const snapshot = await snapshotFor(actorId, request)
    const cached = await scoped(request.workspaceId, actorId, tx => readCurrentEmbedding(tx, snapshot.key, snapshot.fingerprint))
    const vector = cached?.embedding ?? await generateMockIncidentEmbedding(snapshot, embed)
    return persist(actorId, snapshot, vector)
  }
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
  assert.deepEqual(firstMock, { id: firstMock.id, refreshed: true })
  const storedMock = () => scoped(a, admin, tx => tx.incidentEmbedding.findUniqueOrThrow({ where: { id: firstMock.id } }))
  assert.equal((await storedMock()).sourceTextFingerprint, prepared.sourceTextFingerprint)
  assert.deepEqual(validateIncidentEmbedding((await storedMock()).embedding),
    await generateIncidentEmbedding(mockEmbeddingProvider, prepared.text))
  let unnecessaryGenerations = 0
  const unexpectedEmbed = async () => { unnecessaryGenerations++; return firstVector }
  await scoped(a, admin, async tx => updateIncident(tx, await openWorkspace(tx, admin, a), keyA.incidentId, {
    version: 1, priority: 'P2', status: 'ACKNOWLEDGED',
  }))
  assert.deepEqual(await refresh(admin, approval, unexpectedEmbed), { ...firstMock, refreshed: false })
  assert.equal(unnecessaryGenerations, 0)
  await assert.rejects(refresh(reporter), { status: 403 })
  await assert.rejects(refresh(agent), { status: 404 })
  await assert.rejects(refresh(admin, { ...approval, incidentId: keyB.incidentId }), { status: 404 })
  console.log('PASS: new incidents start uncached, mock input excludes private activity and resolution, staff scope is enforced, and non-text updates reuse the cache.')

  const revised = { ...originalText, title: 'Synthetic login failure' }
  await scoped(a, admin, tx => tx.incident.update({
    where: { id: keyA.incidentId }, data: { title: revised.title, version: { increment: 1 } },
  }))
  await assert.rejects(refresh(admin), { status: 409 })
  assert.equal((await storedMock()).sourceTextFingerprint, prepared.sourceTextFingerprint)
  const revisedText = prepareIncidentEmbeddingText(revised)
  const refreshed = await refresh(admin, { ...approval, approvedFingerprint: revisedText.sourceTextFingerprint })
  assert.deepEqual(refreshed, firstMock)
  assert.equal((await storedMock()).sourceTextFingerprint, revisedText.sourceTextFingerprint)
  assert.deepEqual(validateIncidentEmbedding((await storedMock()).embedding),
    await generateIncidentEmbedding(mockEmbeddingProvider, revisedText.text))
  assert.equal(await scoped(a, admin, tx => tx.incidentEmbedding.count({ where: {
    incidentId: keyA.incidentId, embeddingModel: mockEmbeddingProvider.model, inputFormatVersion: prepared.inputFormatVersion,
  } })), 1)
  console.log('PASS: stale text approval is rejected, and fresh approval updates the existing model and format row.')

  const coldKey = await incidentKey(a, reporter)
  const coldApproval = { ...approval, incidentId: coldKey.incidentId }
  const cold = await snapshotFor(admin, coldApproval)
  let calls = 0
  let release
  const paused = new Promise(resolve => { release = resolve })
  const embed = async text => { calls++; await paused; return mockEmbeddingProvider.embed(text) }
  const first = generateMockIncidentEmbedding(cold, embed)
  const second = generateMockIncidentEmbedding(await snapshotFor(admin, coldApproval), embed)
  release()
  const outcomes = await Promise.all([first, second].map(async pending => persist(admin, cold, await pending)))
  assert.equal(calls, 1)
  assert.equal(outcomes[0].id, outcomes[1].id)
  assert.equal(outcomes.filter(item => item.refreshed).length, 1)
  console.log('PASS: overlapping refreshes share one mock generation and save only one cache row.')

  const delayedKey = await incidentKey(a, reporter)
  const delayedApproval = { ...approval, incidentId: delayedKey.incidentId }
  const delayed = await snapshotFor(admin, delayedApproval)
  await assert.rejects(generateMockIncidentEmbedding(delayed, async () => []), { code: 'INVALID_RESPONSE' })
  const now = { ...originalText, description: 'Edited while the mock was running.' }
  const pending = generateMockIncidentEmbedding(delayed, async text => {
    await scoped(a, admin, async tx => updateIncident(tx, await openWorkspace(tx, admin, a), delayedKey.incidentId, {
      version: 1, description: now.description,
    }))
    return mockEmbeddingProvider.embed(text)
  })
  await assert.rejects(persist(admin, delayed, await pending), { status: 409 })
  assert.equal(await scoped(a, admin, tx => tx.incidentEmbedding.count({ where: { incidentId: delayedKey.incidentId } })), 0)
  const replacement = await refresh(admin, {
    ...delayedApproval, approvedFingerprint: prepareIncidentEmbeddingText(now).sourceTextFingerprint,
  })
  assert.equal(replacement.refreshed, true)
  console.log('PASS: invalid output releases the shared refresh, and a concurrent description edit blocks a stale write until reapproved.')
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
