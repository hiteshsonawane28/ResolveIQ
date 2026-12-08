import type { Prisma } from '@prisma/client'
import { HttpError, uuid } from '../http.ts'
import { staffOnly } from '../incidents/service.ts'
import { openWorkspace } from '../workspace-access.ts'
import { generateIncidentEmbedding, prepareIncidentEmbeddingText } from './embedding-provider.ts'
import { saveIncidentEmbedding } from './incident-embedding.ts'
import { mockEmbeddingProvider } from './mock-embedding-provider.ts'

type ApprovedIncident = {
  workspaceId: string
  incidentId: string
  approvedFingerprint: string
}

// The caller supplies its authenticated actor and transaction, and a fingerprint from trusted review.
// Only the local mock runs under this lock.
export async function refreshMockIncidentEmbedding(
  tx: Prisma.TransactionClient,
  actorId: string,
  { workspaceId, incidentId, approvedFingerprint }: ApprovedIncident,
) {
  const workspace = await openWorkspace(tx, actorId, workspaceId)
  staffOnly(workspace)
  if (!uuid.test(incidentId)) throw new HttpError(404, 'Incident not found.')
  const [incident] = await tx.$queryRaw<{ title: string; description: string }[]>`
    SELECT title, description FROM public.incidents
    WHERE organization_id = ${workspace.organizationId}::uuid AND id = ${incidentId}::uuid
    FOR NO KEY UPDATE
  `
  if (!incident) throw new HttpError(404, 'Incident not found.')
  const { text, sourceTextFingerprint, inputFormatVersion } = prepareIncidentEmbeddingText(incident)
  if (sourceTextFingerprint !== approvedFingerprint) {
    throw new HttpError(409, 'The current incident text must be approved before embedding.')
  }

  const key = { organizationId: workspace.organizationId, incidentId, embeddingModel: mockEmbeddingProvider.model, inputFormatVersion }
  const existing = await tx.incidentEmbedding.findUnique({
    where: { organizationId_incidentId_embeddingModel_inputFormatVersion: key },
    select: { id: true, sourceTextFingerprint: true },
  })
  const refreshed = existing?.sourceTextFingerprint !== sourceTextFingerprint
  const { id } = refreshed
    ? await saveIncidentEmbedding(tx, key, sourceTextFingerprint, await generateIncidentEmbedding(mockEmbeddingProvider, text))
    : existing
  return { id, embeddingModel: key.embeddingModel, inputFormatVersion, sourceTextFingerprint, refreshed }
}
