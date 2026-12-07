export class HttpError extends Error {
  constructor(publicStatus: number, message: string) {
    super(message)
    this.status = publicStatus
  }

  readonly status: number
}

export function textField(value: unknown, label: string, min: number, max: number) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (text.length < min || text.length > max || text.includes('\0')) {
    throw new HttpError(400, `${label} must contain ${min}–${max} characters.`)
  }
  return text
}

export const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function emailField(value: unknown) {
  const email = textField(value, 'Email', 3, 254).toLowerCase()
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HttpError(400, 'Enter a valid email address.')
  return email
}
