export class ApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

export async function api<T>(path: string, method = 'GET', body?: object): Promise<T> {
  const response = await fetch('/api' + path, {
    method,
    headers: method === 'GET' ? undefined : {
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
