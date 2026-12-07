import type { Prisma } from '@prisma/client'

export async function setContext(
  tx: Prisma.TransactionClient,
  key: 'resolveiq.user_id' | 'resolveiq.email' | 'resolveiq.workspace_id',
  value: string,
) {
  await tx.$queryRaw`SELECT set_config(${key}, ${value}, true)`
}
