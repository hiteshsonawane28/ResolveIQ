import { randomUUID } from 'node:crypto'
import type { Prisma, WorkspaceRole } from '@prisma/client'
import { Router } from 'express'
import type { Auth } from './auth.ts'
import { setContext } from './db/context.ts'
import { emailField, HttpError, textField } from './http.ts'
import { openWorkspace } from './workspace-access.ts'

export function workspaceRoutes(auth: Auth) {
  const router = Router()

  async function readWorkspace(tx: Prisma.TransactionClient, id: string, role: WorkspaceRole) {
    const workspace = await tx.organization.findUniqueOrThrow({
      where: { id }, include: { settings: { select: { timeZone: true } } },
    })
    return { id, name: workspace.name, slug: workspace.slug, timeZone: workspace.settings?.timeZone ?? 'UTC', role }
  }

  router.get('/', async (request, response) => {
    const workspaces = await auth.asUser(request, async (tx, userId) => {
      const memberships = await tx.membership.findMany({
        where: { userId, active: true }, orderBy: { organizationId: 'asc' },
      })
      const workspaces = []
      for (const { organizationId, role } of memberships) {
        await setContext(tx, 'resolveiq.workspace_id', organizationId)
        workspaces.push(await readWorkspace(tx, organizationId, role))
      }
      return workspaces
    })
    response.json({ workspaces })
  })

  router.post('/', async (request, response) => {
    const workspace = await auth.asUser(request, async (tx, userId) => {
      const name = textField(request.body?.name, 'Workspace name', 1, 80)
      const id = randomUUID()
      const prefix = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'workspace'
      await setContext(tx, 'resolveiq.workspace_id', id)
      await tx.organization.create({ data: { id, name, slug: prefix + '-' + id } })
      await tx.workspaceSettings.create({ data: { organizationId: id } })
      await tx.membership.create({ data: { organizationId: id, userId, role: 'ADMIN' } })
      return readWorkspace(tx, id, 'ADMIN')
    })
    response.status(201).json({ workspace })
  })

  router.get('/:id', async (request, response) => {
    const workspace = await auth.asUser(request, async (tx, userId) => {
      const membership = await openWorkspace(tx, userId, request.params.id)
      return readWorkspace(tx, membership.organizationId, membership.role)
    })
    response.json({ workspace })
  })

  router.patch('/:id/settings', async (request, response) => {
    const workspace = await auth.asUser(request, async (tx, userId) => {
      const { organizationId, role } = await openWorkspace(tx, userId, request.params.id, true)
      const timeZone = textField(request.body?.timeZone, 'Time zone', 1, 80)
      try {
        new Intl.DateTimeFormat('en', { timeZone })
      } catch {
        throw new HttpError(400, 'Enter a valid time zone, such as Asia/Kolkata.')
      }
      await tx.workspaceSettings.upsert({
        where: { organizationId },
        create: { organizationId, timeZone }, update: { timeZone },
      })
      return readWorkspace(tx, organizationId, role)
    })
    response.json({ workspace })
  })

  router.post('/:id/members', async (request, response) => {
    await auth.asUser(request, async (tx, userId) => {
      const { organizationId } = await openWorkspace(tx, userId, request.params.id, true)
      const email = emailField(request.body?.email)
      const role = request.body?.role
      if (role !== 'AGENT' && role !== 'REPORTER') throw new HttpError(400, 'Choose Agent or Reporter.')
      await setContext(tx, 'resolveiq.email', email)
      const member = await tx.user.findUnique({ where: { email }, select: { id: true } })
      if (!member) throw new HttpError(404, 'No registered user has that email address.')
      await tx.membership.createMany({ data: { organizationId, userId: member.id, role } })
    })
    response.sendStatus(201)
  })
  return router
}
