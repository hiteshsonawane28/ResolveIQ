import { z } from 'zod'
import { AiProviderError } from './errors.ts'

const category = z.enum(['ACCESS', 'HARDWARE', 'SOFTWARE', 'NETWORK', 'OTHER'])
const priority = z.enum(['P1', 'P2', 'P3', 'P4'])
const confidence = z.number().min(0).max(1)
const text = (max: number) => z.string().trim().min(1).max(max)
const incidentId = z.string().length(36).refine(id =>
  /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id),
)

export const categorizationSchema = z.strictObject({
  category,
  confidence,
  explanation: text(400),
  keywords: z.array(text(40)).min(1).max(8),
})

export const prioritySchema = z.strictObject({
  priority,
  confidence,
  explanation: text(400),
  potentialImpact: text(300),
  urgency: z.enum(['LOW', 'MEDIUM', 'HIGH', 'IMMEDIATE']),
})

export const resolutionSchema = z.strictObject({
  troubleshootingSteps: z.array(text(300)).min(1).max(8),
  possibleRootCause: text(500),
  recommendedResolution: text(1500),
  similarIncidentIds: z.array(incidentId).max(5),
  safetyWarnings: z.array(text(300)).max(5),
})

export type CategorizationRecommendation = z.infer<typeof categorizationSchema>
export type PriorityRecommendation = z.infer<typeof prioritySchema>
export type ResolutionSuggestion = z.infer<typeof resolutionSchema>

export const recommendationSchemas = {
  categorization: categorizationSchema,
  priority: prioritySchema,
  resolution: resolutionSchema,
} as const

export type RecommendationKind = keyof typeof recommendationSchemas
export type Recommendation<K extends RecommendationKind> = z.infer<(typeof recommendationSchemas)[K]>

const inputSchema = z.strictObject({ title: text(160), description: text(4000) })
export type AiIncidentInput = z.input<typeof inputSchema>

export function validateInput(input: AiIncidentInput) {
  const parsed = inputSchema.safeParse(input)
  if (!parsed.success) throw new AiProviderError('INVALID_REQUEST')
  return parsed.data
}

export function validateRecommendation<K extends RecommendationKind>(kind: K, output: unknown): Recommendation<K> {
  const parsed = recommendationSchemas[kind].safeParse(output)
  if (!parsed.success) throw new AiProviderError('INVALID_RESPONSE')
  return parsed.data as Recommendation<K>
}

export interface AiProvider {
  generate<K extends RecommendationKind>(kind: K, incident: AiIncidentInput): Promise<Recommendation<K>>
}
