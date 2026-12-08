import { validateIncidentEmbedding } from './incident-embedding.ts'

function norm(vector: number[]) {
  return Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0))
}

function cosine(left: number[], right: number[], leftNorm: number) {
  let dot = 0
  for (let i = 0; i < left.length; i++) dot += left[i] * right[i]
  return Math.max(-1, Math.min(1, dot / (leftNorm * norm(right))))
}

export function cosineSimilarity(left: unknown, right: unknown) {
  const query = validateIncidentEmbedding(left)
  return cosine(query, validateIncidentEmbedding(right), norm(query))
}

// Scores valid candidates on [0, 1]. A malformed stored row is skipped by the caller.
export function createEmbeddingScorer(query: unknown) {
  const left = validateIncidentEmbedding(query)
  const leftNorm = norm(left)
  return (stored: unknown): number | null => {
    let right: number[]
    try {
      right = validateIncidentEmbedding(stored)
    } catch {
      return null
    }
    return (1 + cosine(left, right, leftNorm)) / 2
  }
}
