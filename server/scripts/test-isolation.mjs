import assert from 'node:assert/strict'
import { parseEnv } from 'node:util'
import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { PrismaClient } from '@prisma/client'
import { withWorkspace } from '../src/db/workspace.ts'

const app = new PrismaClient()
const migrationEnv = parseEnv(readFileSync(new URL('../.env.migrate', import.meta.url), 'utf8'))
if (!migrationEnv.DATABASE_URL) throw new Error('Missing migration connection')
const owner = new PrismaClient({ datasourceUrl: migrationEnv.DATABASE_URL })
const ids = [randomUUID(), randomUUID()]
const created = []
try {
  const [role] = await app.$queryRaw`SELECT current_user AS name, rolsuper, rolbypassrls
    FROM pg_roles WHERE rolname = current_user`
  assert.equal(role.name, 'resolveiq_app')
  assert.equal(role.rolsuper || role.rolbypassrls, false)
  for (const id of ids) {
    await withWorkspace(owner, id, tx => tx.organization.create({
      data: { id, slug: 'test-' + id, name: 'Isolation fixture', settings: { create: {} } },
    }))
    created.push(id)
  }
  for (const [index, id] of ids.entries()) {
    const other = ids[1 - index]
    await withWorkspace(app, id, async tx => {
      assert.deepEqual((await tx.organization.findMany()).map(x => x.id), [id])
      assert.deepEqual((await tx.workspaceSettings.findMany()).map(x => x.organizationId), [id])
      assert.equal((await tx.workspaceSettings.updateMany({
        where: { organizationId: other }, data: { timeZone: 'Europe/Paris' },
      })).count, 0)
      assert.equal((await tx.workspaceSettings.deleteMany({ where: { organizationId: other } })).count, 0)
      await tx.workspaceSettings.update({ where: { organizationId: id }, data: { timeZone: 'Asia/Kolkata' } })
    })
    await assert.rejects(withWorkspace(app, id, tx => tx.workspaceSettings.create({
      data: { organizationId: other },
    })), /row.level security/i)
    assert.equal(await app.organization.count(), 0)
    assert.equal(await app.workspaceSettings.count(), 0)
  }
  console.log('PASS: both workspaces isolated for reads and writes; absent context sees zero rows.')
} finally {
  try {
    for (const id of created) {
      await withWorkspace(owner, id, tx => tx.organization.delete({ where: { id } }))
    }
  } finally {
    await Promise.all([owner.$disconnect(), app.$disconnect()])
  }
}

