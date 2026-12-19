import { createHash } from 'node:crypto'
import { uuid } from '../http.ts'
import type { AiIncidentInput, AiProvider } from './contracts.ts'
import { readAiConfig } from './config.ts'
import { AiProviderError } from './errors.ts'
import { createAiProvider } from './provider.ts'

export type AiTriageRuntime = Readonly<{
  provider: AiProvider
  model: string
  requiresSummary?: boolean
  allowsInput: (organizationId: string, incidentId: string, fingerprint: string) => boolean
}>

export function triageFingerprint(input: AiIncidentInput) {
  return createHash('sha256').update(JSON.stringify([input.title, input.description])).digest('hex')
}

export function readTriageRuntime(env: NodeJS.ProcessEnv = process.env): AiTriageRuntime | null {
  const config = readAiConfig(env)
  if (config.provider === 'disabled') return null
  const provider = createAiProvider(config)
  if (!provider) return null
  if (config.provider === 'mock') return { provider, model: 'deterministic-mock-v1', allowsInput: () => true }

  // Retain legacy snapshot checks for compatibility. Hosted Gemini routes always require a summary.
  const entries = env.GEMINI_APPROVED_INPUTS?.trim().split(',').filter(Boolean) ?? []
  if (entries.length > 100 || entries.some(entry => {
    const parts = entry.split(':')
    return parts.length !== 3 || !uuid.test(parts[0]) || !uuid.test(parts[1]) || !/^[0-9a-f]{64}$/i.test(parts[2])
  })) throw new AiProviderError('INVALID_CONFIGURATION')
  const approved = new Set(entries.map(entry => entry.toLowerCase()))
  return {
    provider, model: config.textModel, requiresSummary: true,
    allowsInput: (workspace, incident, fingerprint) => approved.has(`${workspace}:${incident}:${fingerprint}`.toLowerCase()),
  }
}
