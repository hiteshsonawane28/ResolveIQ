import { randomBytes } from 'node:crypto'
import { bodyLimit, digest, methods, originKey, signOrigin, canonicalClient, requiresMarker, validTarget, version } from '../server/src/origin.ts'
import { responseCookies, sessionCookie } from '../server/src/origin-cookies.ts'

const noStore = { 'cache-control': 'private, no-store' }

function failure(status: number) {
  return Response.json({ error: 'API request unavailable.' }, { status, headers: noStore })
}

async function boundedBody(request: Request) {
  const length = request.headers.get('content-length')
  const transfer = request.headers.get('transfer-encoding')
  const cancel = (status: number) => {
    void request.body?.cancel().catch(() => {})
    return failure(status)
  }
  if (request.headers.has('trailer') || (transfer !== null && (transfer !== 'chunked' || length !== null)) ||
      (length !== null && !/^(0|[1-9]\d*)$/.test(length))) return cancel(400)
  if (Number(length) > bodyLimit) return cancel(413)
  if (!request.body) return Number(length) === 0 && !transfer ? new Uint8Array(0) : failure(400)
  const reader = request.body.getReader()
  const bytes = new Uint8Array(bodyLimit)
  let size = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (value.byteLength > bodyLimit - size || (length !== null && size + value.byteLength > Number(length))) {
        void reader.cancel().catch(() => {})
        return failure(value.byteLength > bodyLimit - size ? 413 : 400)
      }
      bytes.set(value, size)
      size += value.byteLength
    }
    if (length !== null && size !== Number(length)) return failure(400)
    return bytes.subarray(0, size)
  } catch {
    return failure(400)
  } finally {
    reader.releaseLock()
  }
}

// Only the platform entry point supplies configuration and the HTTPS transport.
export async function forward(request: Request, env: NodeJS.ProcessEnv, send: typeof fetch) {
  try {
    const host = env.RESOLVEIQ_RENDER_HOST
    if (!host || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.onrender\.com$/.test(host)) return failure(503)
    const key = originKey(env.RESOLVEIQ_ORIGIN_KEY)
    const { pathname, search } = new URL(request.url)
    const target = pathname + search
    if (!pathname.startsWith('/api/')) return failure(404)
    const method = request.method
    const upstreamUrl = 'https://' + host + target
    if (!validTarget(target) || new URL(upstreamUrl).href !== upstreamUrl) return failure(400)
    if (!methods.includes(method)) return failure(405)
    // Requires direct Vercel ingress with its standard X-Forwarded-For overwrite.
    const ip = canonicalClient(request.headers.get('x-forwarded-for') ?? '')
    if (!ip) return failure(403)
    const cookie = sessionCookie(request.headers.get('cookie') ?? '')
    const marker = request.headers.get('x-resolveiq-request') ?? ''
    if (cookie === null || (request.headers.has('x-resolveiq-request') && marker !== '1')) return failure(400)
    if (requiresMarker(method, target) && !marker) return failure(403)
    const incomingType = request.headers.get('content-type')
    if (request.headers.has('content-encoding') ||
        (incomingType !== null && !/^application\/json(?:;\s*charset=utf-8)?$/i.test(incomingType))) return failure(415)
    const type = incomingType ? 'application/json' : ''
    const bytes = await boundedBody(request)
    if (bytes instanceof Response) return bytes
    if (bytes.byteLength && !type) return failure(415)
    const hash = digest(bytes)
    const time = String(Date.now())
    const nonce = randomBytes(32).toString('hex')
    const headers = new Headers({
      'x-resolveiq-version': version, 'x-resolveiq-nonce': nonce,
      'x-resolveiq-client': ip, 'x-resolveiq-time': time, 'x-resolveiq-body': hash,
      'x-resolveiq-signature': signOrigin(key, time, nonce, ip, method, target, cookie, marker, type, hash).toString('hex'),
    })
    if (cookie) headers.set('cookie', cookie)
    if (marker) headers.set('x-resolveiq-request', marker)
    if (type) headers.set('content-type', type)
    const upstream = await send(upstreamUrl, {
      method, headers, body: bytes.byteLength ? bytes : undefined,
      redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(30000),
    })
    const cookies = upstream.headers.getSetCookie()
    if (!responseCookies(cookies, method, pathname, upstream.status)) {
      void upstream.body?.cancel().catch(() => {})
      return failure(502)
    }
    const out = new Headers(noStore)
    for (const name of ['content-type', 'ratelimit', 'ratelimit-policy', 'retry-after']) {
      const value = upstream.headers.get(name)
      if (value) out.set(name, value)
    }
    for (const cookie of cookies) out.append('set-cookie', cookie)
    return new Response(upstream.body, { status: upstream.status, headers: out })
  } catch {
    return failure(502)
  }
}

export default {
  fetch(request: Request) {
    return forward(request, process.env, fetch)
  },
}
