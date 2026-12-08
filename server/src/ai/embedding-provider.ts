import { createHash } from 'node:crypto'
import { textField } from '../http.ts'
import { AiProviderError } from './errors.ts'
import { validateIncidentEmbedding } from './incident-embedding.ts'

export const incidentEmbeddingInputFormatVersion = 1

export interface IncidentEmbeddingProvider {
  readonly provider: string
  readonly model: string
  embed(approvedText: string): Promise<readonly number[]>
}

type IncidentText = { title: string; description: string }

export function fingerprintIncidentText({ title, description }: IncidentText) {
  return createHash('sha256').update(JSON.stringify([title, description])).digest('hex')
}

export function prepareIncidentEmbeddingText(incident: IncidentText) {
  const { title, description } = incident
  const normalizedTitle = normalize(textField(title, 'Incident title', 1, 160))
  const normalizedDescription = normalize(textField(description, 'Incident description', 1, 4000))
  // Bind approval to the exact source fields, even when their normalized text is unchanged.
  const sourceTextFingerprint = fingerprintIncidentText(incident)
  return { text: `${normalizedTitle}\n${normalizedDescription}`, sourceTextFingerprint, inputFormatVersion: incidentEmbeddingInputFormatVersion }
}

function normalize(text: string) {
  return text.normalize('NFC').replace(/\s+/gu, ' ')
}

export async function generateIncidentEmbedding(provider: IncidentEmbeddingProvider, approvedText: string) {
  let output: unknown
  try {
    output = await provider.embed(approvedText)
  } catch {
    throw new AiProviderError('PROVIDER_UNAVAILABLE')
  }
  try {
    return validateIncidentEmbedding(output)
  } catch {
    throw new AiProviderError('INVALID_RESPONSE')
  }
}
