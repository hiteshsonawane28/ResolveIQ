import { AiProviderError } from './errors.ts'

export type GeminiConfig = Readonly<{
  provider: 'gemini'
  apiKey: string
  textModel: string
  embeddingModel: string
  timeoutMs: number
}>

export type AiProviderConfig = GeminiConfig | Readonly<{ provider: 'disabled' }> | Readonly<{ provider: 'mock' }>

const modelName = /^(?:models\/)?gemini-[a-z0-9][a-z0-9.-]{0,99}$/
const embeddingModelName = /^(?:models\/)?gemini-embedding-/

export function readAiConfig(env: NodeJS.ProcessEnv = process.env): AiProviderConfig {
  const provider = env.AI_PROVIDER?.trim() ?? 'disabled'
  if (provider === 'disabled' || provider === 'mock') return { provider }
  if (provider !== 'gemini') throw new AiProviderError('INVALID_CONFIGURATION')

  const apiKey = env.GEMINI_API_KEY?.trim() ?? ''
  const textModel = env.GEMINI_TEXT_MODEL?.trim() ?? ''
  const embeddingModel = env.GEMINI_EMBEDDING_MODEL?.trim() ?? ''
  const rawTimeout = env.GEMINI_TIMEOUT_MS?.trim() ?? '10000'
  const timeoutMs = Number(rawTimeout)

  if (!apiKey || /\s/.test(apiKey) || apiKey.startsWith('REPLACE_') ||
      !modelName.test(textModel) || embeddingModelName.test(textModel) ||
      !modelName.test(embeddingModel) || !embeddingModelName.test(embeddingModel) ||
      !/^\d+$/.test(rawTimeout) || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) {
    throw new AiProviderError('INVALID_CONFIGURATION')
  }

  return { provider, apiKey, textModel, embeddingModel, timeoutMs }
}
