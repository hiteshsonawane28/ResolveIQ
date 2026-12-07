export async function apiIsHealthy(signal: AbortSignal): Promise<boolean> {
  const response = await fetch('/api/health', { signal, cache: 'no-store' })
  if (!response.ok) return false
  const body = await response.json()
  return body.service === 'resolveiq-api' && body.status === 'ok'
}
