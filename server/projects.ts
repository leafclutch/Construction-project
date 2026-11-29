import { Hono } from 'hono'
import { jsonObjectFrom } from 'kysely/helpers/postgres'
import { z } from 'zod'
import { ALL_PERMISSIONS, type Permission } from '../src/lib/permissions'
import type { Env } from './auth'
import { asUser } from './db/scope'
import { removeProjectFiles } from './files'
import { Fail, valid } from './http'

// The app's list (a unit test keeps it equal to the database check).
export const permissionList = z.array(z.enum(ALL_PERMISSIONS as [Permission, ...Permission[]])).max(ALL_PERMISSIONS.length)

const optional = (max: number) => z.string().trim().max(max).nullable()
const project = z
  .object({
    name: z.string().trim().min(2).max(200),
    code: optional(120),
    location: optional(200),
    client_name: optional(200),
    status: z.enum(['running', 'on_hold', 'completed']),
    start_date: z.iso.date().nullable(),
  })
  .strict()
// A PATCH with nothing in it is a mistake, not an empty UPDATE.
const something = <T extends object>(o: T) => Object.keys(o).length > 0
const finance = z.object({ contract_amount: z.number().min(0), billed_amount: z.number().min(0) }).partial().strict().refine(something, 'invalid_input')

const org = z.object({ orgId: z.uuid() })
const id = z.object({ id: z.uuid() })
const member = z.object({ id: z.uuid(), userId: z.uuid() })

export const projects = new Hono<Env>()
  // finance is null when this person may not see money; permissions are their own toggles (empty for admins).
  .get('/orgs/:orgId/projects', valid('param', org), async (c) => {
    const { orgId } = c.req.valid('param')
    const rows = await asUser(c.var.userId, (trx) =>
      trx
        .selectFrom('projects as p')
        .selectAll('p')
        .select((eb) => [
          jsonObjectFrom(eb.selectFrom('project_finance as f').select(['f.contract_amount', 'f.billed_amount']).whereRef('f.project_id', '=', 'p.id')).as(
            'finance',
          ),
          eb.selectFrom('project_members as pm').select('pm.permissions').whereRef('pm.project_id', '=', 'p.id').where('pm.user_id', '=', c.var.userId).as('permissions'),
        ])
        .where('p.org_id', '=', orgId)
        .orderBy('p.created_at', 'desc')
        .execute(),
    )
    return c.json(rows.map((r) => ({ ...r, permissions: r.permissions ?? [] })))
  })

  .get('/projects/:id/summary', valid('param', id), async (c) => {
    const row = await asUser(c.var.userId, (trx) => trx.selectFrom('project_summaries').selectAll().where('project_id', '=', c.req.valid('param').id).executeTakeFirst())
    if (!row) throw new Fail(404, 'not_found', 'Project not found.')
    return c.json(row)
  })

  // The finance row comes from a trigger; the contract amount is set right after, in the same transaction.
  .post('/orgs/:orgId/projects', valid('param', org), valid('json', project.extend({ contract_amount: z.number().min(0) })), async (c) => {
    const { contract_amount, ...input } = c.req.valid('json')
    const row = await asUser(c.var.userId, async (trx) => {
      const p = await trx.insertInto('projects').values({ ...input, org_id: c.req.valid('param').orgId }).returningAll().executeTakeFirstOrThrow()
      if (contract_amount > 0) await trx.updateTable('project_finance').set({ contract_amount }).where('project_id', '=', p.id).execute()
      return p
    })
    return c.json(row, 201)
  })

  .patch('/projects/:id', valid('param', id), valid('json', project.partial().refine(something, 'invalid_input')), async (c) => {
    const row = await asUser(c.var.userId, (trx) =>
      trx.updateTable('projects').set(c.req.valid('json')).where('id', '=', c.req.valid('param').id).returning('id').executeTakeFirst(),
    )
    if (!row) throw new Fail(403, '42501', 'Not allowed.')
    return c.json(row)
  })

  .patch('/projects/:id/finance', valid('param', id), valid('json', finance), async (c) => {
    const row = await asUser(c.var.userId, (trx) =>
      trx.updateTable('project_finance').set(c.req.valid('json')).where('project_id', '=', c.req.valid('param').id).returning('project_id').executeTakeFirst(),
    )
    if (!row) throw new Fail(403, '42501', 'Not allowed.')
    return c.json(row)
  })

  // Rows cascade in the database; the uploaded files go after the delete commits.
  .delete('/projects/:id', valid('param', id), async (c) => {
    const row = await asUser(c.var.userId, (trx) => trx.deleteFrom('projects').where('id', '=', c.req.valid('param').id).returning(['id', 'org_id']).executeTakeFirst())
    if (!row) throw new Fail(403, '42501', 'Not allowed.')
    await removeProjectFiles(row.org_id, row.id)
    return c.json({ ok: true })
  })

  // Project team (admins).
  .get('/projects/:id/team', valid('param', id), async (c) => {
    const rows = await asUser(c.var.userId, (trx) =>
      trx
        .selectFrom('project_members as pm')
        .select((eb) => [
          'pm.user_id',
          'pm.permissions',
          jsonObjectFrom(
            eb
              .selectFrom('memberships as m')
              .select((eb2) => [
                'm.active',
                jsonObjectFrom(eb2.selectFrom('profiles as pr').select(['pr.full_name', 'pr.email']).whereRef('pr.id', '=', 'm.user_id')).as('profiles'),
              ])
              .whereRef('m.org_id', '=', 'pm.org_id')
              .whereRef('m.user_id', '=', 'pm.user_id'),
          ).as('memberships'),
        ])
        .where('pm.project_id', '=', c.req.valid('param').id)
        .orderBy('pm.created_at')
        .execute(),
    )
    return c.json(rows)
  })

  .post('/projects/:id/team', valid('param', id), valid('json', z.object({ user_id: z.uuid(), permissions: permissionList })), async (c) => {
    const { user_id, permissions } = c.req.valid('json')
    await asUser(c.var.userId, async (trx) => {
      const p = await trx.selectFrom('projects').select('org_id').where('id', '=', c.req.valid('param').id).executeTakeFirst()
      if (!p) throw new Fail(404, 'not_found', 'Project not found.')
      await trx.insertInto('project_members').values({ project_id: c.req.valid('param').id, org_id: p.org_id, user_id, permissions }).execute()
    })
    return c.json({ ok: true }, 201)
  })

  .patch('/projects/:id/team/:userId', valid('param', member), valid('json', z.object({ permissions: permissionList })), async (c) => {
    const { id: projectId, userId } = c.req.valid('param')
    const row = await asUser(c.var.userId, (trx) =>
      trx
        .updateTable('project_members')
        .set({ permissions: c.req.valid('json').permissions })
        .where('project_id', '=', projectId)
        .where('user_id', '=', userId)
        .returning('user_id')
        .executeTakeFirst(),
    )
    if (!row) throw new Fail(403, '42501', 'Not allowed.')
    return c.json(row)
  })

  .delete('/projects/:id/team/:userId', valid('param', member), async (c) => {
    const { id: projectId, userId } = c.req.valid('param')
    const row = await asUser(c.var.userId, (trx) =>
      trx.deleteFrom('project_members').where('project_id', '=', projectId).where('user_id', '=', userId).returning('user_id').executeTakeFirst(),
    )
    if (!row) throw new Fail(403, '42501', 'Not allowed.')
    return c.json({ ok: true })
  })
