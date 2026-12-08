import { createHash } from 'node:crypto'
import type { IncidentEmbeddingProvider } from './embedding-provider.ts'
import { embeddingDimensions, validateIncidentEmbedding } from './incident-embedding.ts'

// Local token hashing gives repeatable fixtures and some overlap for shared words.
export const mockEmbeddingProvider: IncidentEmbeddingProvider = {
  provider: 'mock',
  model: 'deterministic-mock-embedding-v1',
  async embed(approvedText) {
    const lower = approvedText.toLowerCase()
    const tokens = lower.match(/[\p{L}\p{N}]+/gu) ?? [lower]
    const embedding = Array<number>(embeddingDimensions).fill(0)
    for (const token of tokens) {
      const hash = createHash('sha256').update(token).digest()
      embedding[hash.readUInt32BE(0) % embeddingDimensions] += 1
    }
    const norm = Math.sqrt(embedding.reduce((sum, value) => sum + value * value, 0))
    return validateIncidentEmbedding(embedding.map(value => value / norm))
  },
}
