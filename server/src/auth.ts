import type { Prisma, PrismaClient } from '@prisma/client'
import bcrypt from 'bcryptjs'
import { clientIdentity } from './origin.ts'
import { ipKeyGenerator, rateLimit } from 'express-rate-limit'
import { Router } from 'express'
import type { CookieOptions, Request, Response } from 'express'
import { jwtVerify, SignJWT } from 'jose'
import { setContext } from './db/context.ts'
import { emailField, HttpError, textField, uuid } from './http.ts'
import { sessionName as cookieName } from './origin-cookies.ts'

const lifetime = 30 * 60
const issuer = 'resolveiq'
const audience = 'resolveiq-web'
const publicUser = { id: true, email: true, displayName: true } as const
const dummyHash = '$2b$12$kng0WALEsjDRcyIXoVb5Tu.hMkdwUiYt1WAY0QbQs4Ax7sBj2mbBG'

export function createAuth(db: PrismaClient, secret: string, secure: boolean) {
  if (Buffer.byteLength(secret) < 32) throw new Error('JWT_SECRET must contain at least 32 bytes')
  const key = new TextEncoder().encode(secret)
  const cookie: CookieOptions = { httpOnly: true, sameSite: 'strict', secure, path: '/api' }

  async function startSession(tx: Prisma.TransactionClient, userId: string) {
    const expires = Math.floor(Date.now() / 1000) + lifetime
    await setContext(tx, 'resolveiq.user_id', userId)
    const session = await tx.session.create({ data: { userId, expiresAt: new Date(expires * 1000) } })
    return new SignJWT({})
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setIssuer(issuer).setAudience(audience).setSubject(userId).setJti(session.id)
      .setIssuedAt().setExpirationTime(expires).sign(key)
  }

  async function authenticate(request: Request) {
    const token = request.headers.cookie?.split(';').map(piece => piece.trim())
      .find(piece => piece.startsWith(cookieName + '='))?.slice(cookieName.length + 1)
    if (!token) throw new HttpError(401, 'Sign in to continue.')
    let claims
    try {
      const { payload } = await jwtVerify(token, key, {
        algorithms: ['HS256'], issuer, audience, typ: 'JWT', requiredClaims: ['exp', 'sub', 'jti'],
      })
      claims = payload
    } catch {
      throw new HttpError(401, 'Sign in to continue.')
    }
    const { sub: userId, jti: sessionId } = claims
    if (!userId || !sessionId || !uuid.test(userId) || !uuid.test(sessionId)) {
      throw new HttpError(401, 'Sign in to continue.')
    }
    return { userId, sessionId }
  }

  // The session and the operation share one transaction. Workspace roles are read inside it.
  async function asUser<T>(
    request: Request,
    work: (tx: Prisma.TransactionClient, userId: string, sessionId: string) => Promise<T>,
  ) {
    const { userId, sessionId } = await authenticate(request)
    return db.$transaction(async tx => {
      await setContext(tx, 'resolveiq.user_id', userId)
      const active = await tx.session.findFirst({
        where: { id: sessionId, userId, revokedAt: null, expiresAt: { gt: new Date() } },
        select: { id: true },
      })
      if (!active) throw new HttpError(401, 'Sign in to continue.')
      return work(tx, userId, sessionId)
    })
  }

  // Call after acquiring the incident lock. FOR SHARE conflicts with logout's revocation update.
  async function lockActiveSession(tx: Prisma.TransactionClient, userId: string, sessionId: string) {
    const [active] = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM public.sessions
      WHERE id = ${sessionId}::uuid AND user_id = ${userId}::uuid
        AND revoked_at IS NULL AND expires_at > clock_timestamp()
      FOR SHARE
    `
    if (!active) throw new HttpError(401, 'Sign in to continue.')
  }

  const router = Router()
  const attempts = rateLimit({
    keyGenerator: request => ipKeyGenerator(clientIdentity(request)),
    windowMs: 15 * 60 * 1000, limit: 25, standardHeaders: 'draft-8', legacyHeaders: false,
    message: { error: 'Too many attempts. Try again later.' },
  })

  function passwordField(value: unknown, minimum: number) {
    if (typeof value !== 'string' || value.length < minimum || Buffer.byteLength(value) > 72) {
      throw new HttpError(400, `Password must be at least ${minimum} characters and at most 72 UTF-8 bytes.`)
    }
    return value
  }

  function signedIn(response: Response, status: number, user: object, token: string) {
    response.cookie(cookieName, token, { ...cookie, maxAge: lifetime * 1000 }).status(status).json({ user })
  }

  router.post('/register', attempts, async (request, response) => {
    const email = emailField(request.body?.email)
    const displayName = textField(request.body?.displayName, 'Name', 1, 80)
    const passwordHash = await bcrypt.hash(passwordField(request.body?.password, 12), 12)
    const { user, token } = await db.$transaction(async tx => {
      await setContext(tx, 'resolveiq.email', email)
      const user = await tx.user.create({ data: { email, displayName, passwordHash }, select: publicUser })
      return { user, token: await startSession(tx, user.id) }
    })
    signedIn(response, 201, user, token)
  })

  router.post('/login', attempts, async (request, response) => {
    const email = emailField(request.body?.email)
    const password = passwordField(request.body?.password, 1)
    const account = await db.$transaction(async tx => {
      await setContext(tx, 'resolveiq.email', email)
      return tx.user.findUnique({ where: { email } })
    })
    const matches = await bcrypt.compare(password, account?.passwordHash ?? dummyHash)
    if (!account || !matches) throw new HttpError(401, 'Email or password is incorrect.')
    const token = await db.$transaction(tx => startSession(tx, account.id))
    signedIn(response, 200, { id: account.id, email: account.email, displayName: account.displayName }, token)
  })

  router.get('/me', async (request, response) => {
    const user = await asUser(request, (tx, id) => tx.user.findUniqueOrThrow({ where: { id }, select: publicUser }))
    response.json({ user })
  })

  router.post('/logout', async (request, response) => {
    try {
      await asUser(request, (tx, _userId, id) => tx.session.update({
        where: { id }, data: { revokedAt: new Date() },
      }))
    } catch (error) {
      if (!(error instanceof HttpError) || error.status !== 401) throw error
    }
    response.clearCookie(cookieName, cookie).sendStatus(204)
  })
  return { router, asUser, lockActiveSession }
}

export type Auth = ReturnType<typeof createAuth>
