import { readAiConfig } from './config.ts'
import type { AiProviderConfig } from './config.ts'
import type { AiProvider } from './contracts.ts'
import { createGeminiProvider } from './gemini-provider.ts'
import { createMockProvider } from './mock-provider.ts'

export function createAiProvider(config: AiProviderConfig = readAiConfig()): AiProvider | null {
  if (config.provider === 'gemini') return createGeminiProvider(config)
  if (config.provider === 'mock') return createMockProvider()
  return null
}
