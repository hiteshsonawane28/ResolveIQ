const messages = {
  INVALID_CONFIGURATION: 'AI provider configuration is invalid.',
  INVALID_REQUEST: 'The AI request contains unsupported input.',
  INVALID_RESPONSE: 'The AI provider returned an invalid response.',
  TIMEOUT: 'The AI request timed out.',
  RATE_LIMITED: 'The AI provider is rate limiting requests. Try again later.',
  QUOTA_EXHAUSTED: 'The AI provider quota is exhausted.',
  NETWORK_FAILURE: 'Could not reach the AI provider.',
  PROVIDER_UNAVAILABLE: 'The AI provider is temporarily unavailable.',
  PROVIDER_REJECTED: 'The AI provider could not process this request.',
} as const

export type AiErrorCode = keyof typeof messages

export class AiProviderError extends Error {
  readonly code: AiErrorCode

  constructor(code: AiErrorCode) {
    super(messages[code])
    this.name = 'AiProviderError'
    this.code = code
  }
}
