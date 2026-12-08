import type { Incident, Prisma } from '@prisma/client'
import { formatIncidentNumber } from '../incidents/service.ts'
import { fingerprintIncidentText } from './embedding-provider.ts'
import { createEmbeddingScorer } from './embedding-similarity.ts'
import { validateIncidentEmbedding } from './incident-embedding.ts'
import type { EmbeddingKey } from './incident-embedding.ts'

type Candidate = Pick<Incident, 'id' | 'number' | 'title' | 'description' | 'status' | 'category' | 'priority'> & {
  embedding: unknown
  sourceTextFingerprint: string
}

export async function readCurrentEmbedding(tx: Prisma.TransactionClient, key: EmbeddingKey, fingerprint: string) {
  // Widen REAL values losslessly to avoid Prisma rounding them on decode.
  const [stored] = await tx.$queryRaw<{ embedding: unknown }[]>`
    SELECT embedding::double precision[] AS embedding
    FROM public.incident_embeddings
    WHERE organization_id = ${key.organizationId}::uuid AND incident_id = ${key.incidentId}::uuid
      AND embedding_model = ${key.embeddingModel} AND input_format_version = ${key.inputFormatVersion}
      AND source_text_fingerprint = ${fingerprint}
  `
  if (!stored) return undefined
  try {
    return validateIncidentEmbedding(stored.embedding)
  } catch {
    return undefined
  }
}

export function readSimilarCandidates(tx: Prisma.TransactionClient, source: EmbeddingKey, candidateLimit: number) {
  // Read candidate text and vectors in the same statement under the caller's RLS context.
  // Build the same compact JSON pair as JSON.stringify([title, description]) before limiting the pool.
  return tx.$queryRaw<Candidate[]>`
    SELECT i.id, i.number, i.title, i.description, i.status::text AS status, i.category::text AS category,
           i.priority::text AS priority, e.embedding::double precision[] AS embedding,
           e.source_text_fingerprint AS "sourceTextFingerprint"
    FROM public.incident_embeddings e
    JOIN public.incidents i ON i.organization_id = e.organization_id AND i.id = e.incident_id
    WHERE e.organization_id = ${source.organizationId}::uuid
      AND e.incident_id <> ${source.incidentId}::uuid
      AND e.embedding_model = ${source.embeddingModel}
      AND e.input_format_version = ${source.inputFormatVersion}
      AND e.source_text_fingerprint = encode(sha256(convert_to(
        '[' || to_json(i.title)::text || ',' || to_json(i.description)::text || ']', 'UTF8'
      )), 'hex')
    ORDER BY e.incident_id
    LIMIT ${candidateLimit}
  `
}

export function rankSimilarIncidents(candidates: Candidate[], embedding: number[]) {
  const score = createEmbeddingScorer(embedding)
  return candidates.flatMap(candidate => {
    if (candidate.sourceTextFingerprint !== fingerprintIncidentText(candidate)) return []
    const similarity = score(candidate.embedding)
    if (similarity === null) return []
    const { id, number, title, status, category, priority } = candidate
    return [{ id, number: formatIncidentNumber(number), title, status, category, priority, similarity }]
  }).sort((a, b) => b.similarity - a.similarity || a.id.localeCompare(b.id)).slice(0, 5)
}
