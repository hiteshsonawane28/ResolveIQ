import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { sessionCookie } from './origin-cookies.ts'
import { isIP } from 'node:net'
import type { Request, RequestHandler } from 'express'

const hex = /^[a-f0-9]{64}$/

export function originKey(value: string | undefined) {
  if (!value || !hex.test(value)) throw new Error('Origin authentication requires a 32-byte lowercase hex key.')
  return Buffer.from(value, 'hex')
}

export function originKeys(env: NodeJS.ProcessEnv) {
  if (env.RENDER && env.NODE_ENV !== 'production') throw new Error('Render requires production mode.')
  const current = env.RESOLVEIQ_ORIGIN_KEY
  const previous = env.RESOLVEIQ_ORIGIN_PREVIOUS_KEY
  if (env.NODE_ENV !== 'production' && env.RESOLVEIQ_HOSTED_RUNTIME !== '1' &&
      !env.RENDER && current === undefined && previous === undefined) return []
  const keys = [originKey(current)]
  if (previous !== undefined) keys.push(originKey(previous))
  if (previous === current || current === env.JWT_SECRET ||
      (previous !== undefined && previous === env.JWT_SECRET)) throw new Error('Use distinct origin and session keys.')
  return keys
}

export function validClient(ip: string) {
  return canonicalClient(ip) === ip && ip !== ''
}

export function canonicalClient(ip: string) {
  if (ip.includes('%')) return ''
  const family = isIP(ip)
  if (family === 4) return ip
  return family === 6 ? new URL('http://[' + ip + ']/').hostname.slice(1, -1) : ''
}

export function digest(bytes: Uint8Array) {
  return createHash('sha256').update(bytes).digest('hex')
}

export const version = 'resolveiq-v2'
export const bodyLimit = 16384
export const methods = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']

// Both boundaries use the validated wire target. Express matches route literals case-insensitively.
export function requiresMarker(method: string, target: string) {
  if (method === 'HEAD') return false
  return method !== 'GET' || /^\/api\/workspaces\/[^/]+\/incidents\/[^/]+\/ai\/similar$/i.test(target.split('?')[0])
}

// Current API paths consist of literal segments and UUIDs. Preserve the serialized
// query, including ordering, but reject ambiguous or repeated scalar names.
export function validTarget(target: string) {
  const [path, query, extra] = target.split('?')
  if (extra !== undefined || !/^\/api(?:\/[A-Za-z0-9_-]+)+$/.test(path)) return false
  if (query === undefined) return true
  const names = new Set<string>()
  for (const field of query.split('&')) {
    const [name, value, rest] = field.split('=')
    if (rest !== undefined || !/^[A-Za-z][A-Za-z0-9_]*$/.test(name) || names.has(name) ||
        value === undefined || !/^(?:[A-Za-z0-9._~+*-]|%[0-9A-Fa-f]{2})*$/.test(value)) return false
    try {
      if (/[\x00-\x1f\x7f]/.test(decodeURIComponent(value))) return false
    } catch { return false }
    names.add(name)
  }
  return true
}

export function signOrigin(key: Buffer, time: string, nonce: string, ip: string, method: string,
  target: string, cookie: string, marker: string, contentType: string, hash: string) {
  const message = JSON.stringify([version, time, nonce, ip, method, target, cookie, marker, contentType, hash])
  return createHmac('sha256', key).update(message, 'utf8').digest()
}

type Envelope = { nonce: string, time: string, ip: string, hash: string, verified: boolean }
const envelopes = new WeakMap<Request, Envelope>()
const clients = new WeakMap<Request, string>()
export function clientIdentity(req: Request) {
  return clients.get(req) ?? req.socket.remoteAddress ?? 'unknown'
}

function uniqueHeaders(req: Request) {
  const seen = new Set<string>()
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    const name = req.rawHeaders[i].toLowerCase()
    if (!name.startsWith('x-resolveiq-') &&
        !['cookie', 'content-type', 'content-length', 'transfer-encoding', 'host'].includes(name)) continue
    if (seen.has(name)) return false
    seen.add(name)
  }
  return true
}

export function authenticateOrigin(keys: Buffer[]): RequestHandler {
  return (req, res, next) => {
    const header = (name: string) => req.get(name) ?? ''
    const time = header('x-resolveiq-time')
    const nonce = header('x-resolveiq-nonce')
    const ip = header('x-resolveiq-client')
    const hash = header('x-resolveiq-body')
    const mac = header('x-resolveiq-signature')
    const marker = header('x-resolveiq-request')
    const cookie = header('cookie')
    const type = header('content-type')
    const length = req.get('content-length')
    const transfer = req.get('transfer-encoding')
    res.set('Cache-Control', 'private, no-store')
    const reject = (status = 403) => { res.status(status).json({ error: 'Forbidden.' }) }
    if (!uniqueHeaders(req) || req.originalUrl !== req.url || !validTarget(req.originalUrl) ||
        !methods.includes(req.method) ||
        (req.get('cookie') !== undefined && !cookie) ||
        (req.get('x-resolveiq-request') !== undefined && marker !== '1') ||
        (transfer !== undefined && (transfer !== 'chunked' || length !== undefined)) ||
        (length !== undefined && !/^(0|[1-9]\d*)$/.test(length)) || req.get('trailer') !== undefined) return reject(400)
    if (length !== undefined && Number(length) > bodyLimit) return reject(413)
    if (req.get('content-encoding') !== undefined ||
        (req.get('content-type') !== undefined && type !== 'application/json')) return reject(415)
    if (sessionCookie(cookie) !== cookie || header('x-resolveiq-version') !== version || !/^[1-9]\d{12}$/.test(time) ||
        Math.abs(Date.now() - Number(time)) > 30000 || !hex.test(nonce) ||
        !validClient(ip) || !hex.test(hash) || !hex.test(mac)) return reject()
    const supplied = Buffer.from(mac, 'hex')
    let valid = false
    for (const key of keys) {
      const expected = signOrigin(key, time, nonce, ip, req.method, req.originalUrl, cookie, marker, type, hash)
      valid = timingSafeEqual(expected, supplied) || valid
    }
    if (!valid) return reject()
    const empty = transfer === undefined && (length === undefined || length === '0')
    if (empty && hash !== digest(Buffer.alloc(0))) return reject()
    if (!empty && (!type || ['GET', 'HEAD'].includes(req.method))) return reject(400)
    envelopes.set(req, { nonce, time, ip, hash, verified: empty })
    next()
  }
}

// Express calls verify before decoding JSON. Never treat a skipped parser as evidence.
export function verifyBody(request: IncomingMessage, _res: ServerResponse, bytes: Buffer) {
  const envelope = envelopes.get(request as Request)
  if (!envelope || digest(bytes) !== envelope.hash) throw new Error('Body authentication failed')
  envelope.verified = true
}

export function admitOrigin(reserve: (nonce: string, time: string) => Promise<boolean>): RequestHandler {
  return async (req, res, next) => {
    const envelope = envelopes.get(req)
    if (!envelope?.verified || req.rawTrailers.length ||
        (requiresMarker(req.method, req.originalUrl) && req.get('x-resolveiq-request') !== '1')) {
      res.status(403).json({ error: 'Forbidden.' })
      return
    }
    try {
      const result = await reserve(envelope.nonce, envelope.time)
      if (result === false) {
        res.status(403).json({ error: 'Forbidden.' })
        return
      }
      if (result !== true) throw new Error('Uncertain admission')
    } catch {
      res.status(503).json({ error: 'API request unavailable.' })
      return
    }
    clients.set(req, envelope.ip)
    next()
  }
}
