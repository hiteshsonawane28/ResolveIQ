import type { Prisma } from '@prisma/client'

export const embeddingDimensions = 768

export type EmbeddingKey = Pick<Prisma.IncidentEmbeddingUncheckedCreateInput,
  'organizationId' | 'incidentId' | 'embeddingModel' | 'inputFormatVersion'>

export function validateIncidentEmbedding(input: unknown): number[] {
  if (!Array.isArray(input) || input.length !== embeddingDimensions) {
    throw new Error('An incident embedding must contain exactly 768 dimensions.')
  }

  const embedding: number[] = []
  let squaredNorm = 0
  for (const value of input) {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new Error('Incident embedding dimensions must be finite numbers.')
    }
    const storedValue = Math.fround(value)
    if (!Number.isFinite(storedValue)) {
      throw new Error('An incident embedding dimension exceeds the PostgreSQL REAL range.')
    }
    embedding.push(storedValue)
    squaredNorm += storedValue * storedValue
  }
  if (squaredNorm === 0) {
    throw new Error('An incident embedding must have a non-zero norm at REAL precision.')
  }
  return embedding
}

// Use the caller's transaction after its workspace and actor have been verified.
export function saveIncidentEmbedding(
  tx: Prisma.TransactionClient,
  key: EmbeddingKey,
  sourceTextFingerprint: string,
  input: unknown,
) {
  const embedding = validateIncidentEmbedding(input)
  return tx.incidentEmbedding.upsert({
    where: { organizationId_incidentId_embeddingModel_inputFormatVersion: key },
    create: { ...key, embedding, sourceTextFingerprint },
    update: { embedding, sourceTextFingerprint },
  })
}
