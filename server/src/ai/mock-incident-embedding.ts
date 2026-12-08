import type { Incident, Prisma } from '@prisma/client'
import { HttpError } from '../http.ts'
import { fingerprintIncidentText, generateIncidentEmbedding, prepareIncidentEmbeddingText } from './embedding-provider.ts'
import type { IncidentEmbeddingProvider } from './embedding-provider.ts'
import { readCurrentEmbedding, saveIncidentEmbedding } from './incident-embedding.ts'
import { mockEmbeddingProvider } from './mock-embedding-provider.ts'

type SourceIncident = Pick<Incident, 'id' | 'organizationId' | 'title' | 'description'>

export function prepareMockIncidentEmbedding(incident: SourceIncident, approvedFingerprint?: string) {
  const prepared = prepareIncidentEmbeddingText(incident)
  if (approvedFingerprint !== undefined && prepared.sourceTextFingerprint !== approvedFingerprint) {
    throw new HttpError(409, 'The current incident text must be approved before embedding.')
  }
  const key = {
    organizationId: incident.organizationId, incidentId: incident.id,
    embeddingModel: mockEmbeddingProvider.model, inputFormatVersion: prepared.inputFormatVersion,
  }
  return { key, text: prepared.text, fingerprint: prepared.sourceTextFingerprint }
}

type MockEmbeddingSnapshot = ReturnType<typeof prepareMockIncidentEmbedding>

const generating = new Map<string, Promise<number[]>>()

// Call only after authorizing the source, and outside a database transaction.
export function generateMockIncidentEmbedding(snapshot: MockEmbeddingSnapshot, embed = mockEmbeddingProvider.embed) {
  const { organizationId, incidentId, embeddingModel, inputFormatVersion } = snapshot.key
  const key = JSON.stringify([organizationId, incidentId, embeddingModel, inputFormatVersion, snapshot.fingerprint])
  const existing = generating.get(key)
  if (existing) return existing

  const provider: IncidentEmbeddingProvider = { ...mockEmbeddingProvider, embed }
  const pending = generateIncidentEmbedding(provider, snapshot.text).finally(() => { generating.delete(key) })
  generating.set(key, pending)
  return pending
}

// The caller must lock the source and revalidate authorization in this transaction.
export async function storeMockIncidentEmbedding(
  tx: Prisma.TransactionClient, lockedIncident: SourceIncident, snapshot: MockEmbeddingSnapshot, embedding: number[],
) {
  const { key, fingerprint } = snapshot
  if (lockedIncident.organizationId !== key.organizationId || lockedIncident.id !== key.incidentId) {
    throw new HttpError(404, 'Incident not found.')
  }
  if (fingerprintIncidentText(lockedIncident) !== fingerprint) {
    throw new HttpError(409, 'The incident text changed. Reload it before searching again.')
  }
  const existing = await readCurrentEmbedding(tx, key, fingerprint)
  if (existing) return { id: existing.id, refreshed: false }
  const saved = await saveIncidentEmbedding(tx, key, fingerprint, embedding)
  return { id: saved.id, refreshed: true }
}
