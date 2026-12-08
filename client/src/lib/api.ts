export class ApiError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

export async function api<T>(
  path: string, method = 'GET', body?: object, signal?: AbortSignal, options?: { protectedRead?: boolean },
): Promise<T> {
  const response = await fetch('/api' + path, {
    method,
    signal,
    headers: method === 'GET' ? (options?.protectedRead ? { 'X-ResolveIQ-Request': '1' } : undefined) : {
      'Content-Type': 'application/json',
      'X-ResolveIQ-Request': '1',
    },
    body: body ? JSON.stringify(body) : undefined,
  })
  if (!response.ok) {
    const error = await response.json().catch(() => null)
    throw new ApiError(response.status, error?.error || 'Could not complete the request.')
  }
  return (response.status === 204 || response.headers.get('content-type')?.includes('text/plain')
    ? undefined : await response.json()) as T
}
