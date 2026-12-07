import type { Prisma, PrismaClient } from '@prisma/client'

// Callers must supply a workspace verified by trusted server code.
export function withWorkspace<T>(
  client: PrismaClient,
  workspaceId: string,
  work: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  return client.$transaction(async tx => {
    await tx.$queryRaw`SELECT set_config('resolveiq.workspace_id', ${workspaceId}::uuid::text, true)`
    return work(tx)
  })
}
