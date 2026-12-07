import { AiProviderError } from './errors.ts'
import type { AiErrorCode } from './errors.ts'
import { validateInput, validateRecommendation } from './contracts.ts'
import type { AiProvider, Recommendation, RecommendationKind, AiIncidentInput } from './contracts.ts'

const fixtures = {
  categorization: {
    category: 'SOFTWARE', confidence: 0.8, explanation: 'The synthetic example concerns an application.',
    keywords: ['application', 'startup'],
  },
  priority: {
    priority: 'P3', confidence: 0.75, explanation: 'The synthetic example describes a limited disruption.',
    potentialImpact: 'One user may be unable to open the application.', urgency: 'MEDIUM',
  },
  resolution: {
    troubleshootingSteps: ['Confirm the error and the affected application version.'],
    possibleRootCause: 'A recent application configuration change may be involved.',
    recommendedResolution: 'Review the approved application configuration with the support owner.',
    similarIncidentIds: [], safetyWarnings: ['Confirm impact before changing shared settings.'],
  },
} as const

export function createMockProvider(failure?: AiErrorCode): AiProvider {
  return {
    async generate<K extends RecommendationKind>(kind: K, incident: AiIncidentInput): Promise<Recommendation<K>> {
      validateInput(incident)
      if (failure) throw new AiProviderError(failure)
      return validateRecommendation(kind, fixtures[kind])
    },
  }
}
