import type { Prisma } from '@prisma/client'
import { setContext } from './db/context.ts'
import { HttpError, uuid } from './http.ts'

export async function openWorkspace(tx: Prisma.TransactionClient, userId: string, id: string, admin = false) {
  if (!uuid.test(id)) throw new HttpError(404, 'Workspace not found.')
  const membership = await tx.membership.findFirst({
    where: { organizationId: id, userId, active: true },
  })
  if (!membership) throw new HttpError(404, 'Workspace not found.')
  if (admin && membership.role !== 'ADMIN') throw new HttpError(403, 'Workspace admin access is required.')
  await setContext(tx, 'resolveiq.workspace_id', membership.organizationId)
  return membership
}
