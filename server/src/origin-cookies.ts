export const sessionName = 'resolveiq_session'
const jwt = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/

// null is malformed, '' is absent. Never decode cookie names or forward unrelated cookies.
export function sessionCookie(raw: string): string | null {
  if (!raw) return ''
  let selected = ''
  for (const item of raw.split(';')) {
    const pair = item.trimStart()
    const index = pair.indexOf('=')
    if (index < 1) return null
    const name = pair.slice(0, index)
    const value = pair.slice(index + 1)
    if (!/^[A-Za-z0-9!#$&'*+.^_`|~-]+$/.test(name) ||
        !/^(?:[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]*|"[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]*")$/.test(value)) return null
    if (name.toLowerCase() !== sessionName) continue
    if (selected || name !== sessionName || value.length > 4096 || !jwt.test(value)) return null
    selected = pair
  }
  return selected
}

export function responseCookies(values: string[], method: string, path: string, status: number) {
  const issue = method === 'POST' && ((path === '/api/auth/login' && status === 200) ||
    (path === '/api/auth/register' && status === 201))
  const clear = method === 'POST' && path === '/api/auth/logout' && status === 204
  if (!issue && !clear) return values.length === 0
  if (values.length !== 1) return false
  const [pair, ...parts] = values[0].split('; ')
  if (clear ? pair !== sessionName + '=' : !pair || sessionCookie(pair) !== pair) return false
  const required = new Set(['Path=/api', 'HttpOnly', 'Secure', 'SameSite=Strict'])
  if (issue) required.add('Max-Age=1800')
  let expires = false
  for (const part of parts) {
    if (required.delete(part)) continue
    if (expires || !part.startsWith('Expires=')) return false
    const date = part.slice(8)
    const ms = Date.parse(date)
    if (!Number.isFinite(ms) || new Date(ms).toUTCString() !== date) return false
    if (clear ? ms !== 0 : ms <= Date.now() || ms > Date.now() + 1830000) return false
    expires = true
  }
  return expires && required.size === 0
}
