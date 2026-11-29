import { randomInt } from 'node:crypto'
import { Hono } from 'hono'
import { sql, type ExpressionBuilder } from 'kysely'
import { jsonArrayFrom, jsonObjectFrom } from 'kysely/helpers/postgres'
import { z } from 'zod'
import { hashPassword, type Env } from './auth'
import { asUser } from './db/scope'
import type { DB } from './db/types'
import { removeStored } from './files'
import { Fail, valid } from './http'
import { permissionList } from './projects'

// Staff, firms (super admin), own profile and notification subscriptions. Who may do what
// is checked inside the app.* functions and RLS; these routes only shape the requests.

// 12 characters from an alphabet without look-alikes (0/O, 1/l/I), shown as xxxx-xxxx-xxxx.
const ALPHABET = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789'
export function tempPassword() {
  const c = Array.from({ length: 12 }, () => ALPHABET[randomInt(ALPHABET.length)])
  return `${c.slice(0, 4).join('')}-${c.slice(4, 8).join('')}-${c.slice(8).join('')}`
}

const name = z.string().trim().min(1).max(120)
const email = z.email().trim().toLowerCase().max(254)
const org = z.object({ orgId: z.uuid() })
const person = z.object({ orgId: z.uuid(), userId: z.uuid() })

// { full_name, email } of the membership's person, nested like the app expects.
// The server POSTs to a subscription's endpoint, so only real browser push services are accepted
// (never an address inside the VPS). Chrome/Edge/Brave/Samsung: FCM; Firefox; Safari; Windows.
const PUSH_HOSTS = ['fcm.googleapis.com', 'push.services.mozilla.com', 'push.apple.com', 'notify.windows.com']
export const pushEndpoint = z
  .url()
  .max(1000)
  .refine((u) => {
    const { protocol, hostname } = new URL(u)
    return protocol === 'https:' && PUSH_HOSTS.some((h) => hostname === h || hostname.endsWith(`.${h}`))
  }, 'push_service')

const profileOf = (eb: ExpressionBuilder<DB & { m: DB['memberships'] }, 'm'>) =>
  jsonObjectFrom(eb.selectFrom('profiles as pr').select(['pr.full_name', 'pr.email']).whereRef('pr.id', '=', 'm.user_id')).as('profiles')

export const accounts = new Hono<Env>()
  // ---- Staff (owner/admin) ----

  .get('/orgs/:orgId/staff', valid('param', org), async (c) => {
    const rows = await asUser(c.var.userId, (trx) =>
      trx
        .selectFrom('memberships as m')
        .select((eb) => ['m.user_id', 'm.role', 'm.active', 'm.created_at', profileOf(eb)])
        .where('m.org_id', '=', c.req.valid('param').orgId)
        .orderBy('m.created_at')
        .execute(),
    )
    return c.json(rows)
  })

  .get('/orgs/:orgId/assignments', valid('param', org), async (c) => {
    const rows = await asUser(c.var.userId, (trx) =>
      trx.selectFrom('project_members').select(['user_id', 'project_id']).where('org_id', '=', c.req.valid('param').orgId).execute(),
    )
    return c.json(rows)
  })

  .post(
    '/orgs/:orgId/staff',
    valid('param', org),
    valid(
      'json',
      z.object({ full_name: name, email, role: z.enum(['site_staff', 'admin']), project_id: z.uuid().optional(), permissions: permissionList.optional() }),
    ),
    async (c) => {
      const b = c.req.valid('json')
      const password = tempPassword()
      const passwordHash = await hashPassword(password)
      const { rows } = await asUser(c.var.userId, (trx) =>
        sql<{ id: string }>`select app.create_staff(${c.req.valid('param').orgId}, ${b.full_name}, ${b.email}, ${b.role}, ${passwordHash},
          ${b.project_id ?? null}, ${b.permissions ?? []}::text[]) as id`.execute(trx),
      )
      return c.json({ email: b.email, password, user_id: rows[0].id }, 201)
    },
  )

  .patch('/orgs/:orgId/staff/:userId', valid('param', person), valid('json', z.object({ active: z.boolean(), role: z.enum(['site_staff', 'admin']) }).partial()), async (c) => {
    const { orgId, userId } = c.req.valid('param')
    const changes = c.req.valid('json')
    if (!Object.keys(changes).length) throw new Fail(400, 'invalid_input', 'Nothing to change.')
    const row = await asUser(c.var.userId, (trx) =>
      trx.updateTable('memberships').set(changes).where('org_id', '=', orgId).where('user_id', '=', userId).returning('user_id').executeTakeFirst(),
    )
    if (!row) throw new Fail(403, '42501', 'Not allowed.')
    return c.json(row)
  })

  // Owner/admin for their people, super admin for anyone (a firm owner).
  .post('/orgs/:orgId/staff/:userId/reset-password', valid('param', person), async (c) => {
    const { orgId, userId } = c.req.valid('param')
    const password = tempPassword()
    const passwordHash = await hashPassword(password)
    const { rows } = await asUser(c.var.userId, (trx) => sql<{ email: string }>`select app.reset_password(${orgId}, ${userId}, ${passwordHash}) as email`.execute(trx))
    return c.json({ email: rows[0].email, password })
  })

  // ---- Firms (super admin) ----

  // ponytail: loads every firm at once; page it when there are more than a few hundred.
  .get('/platform/firms', async (c) => {
    const rows = await asUser(c.var.userId, async (trx) => {
      const admin = await trx.selectFrom('platform_admins').select('user_id').where('user_id', '=', c.var.userId).executeTakeFirst()
      if (!admin) throw new Fail(403, 'forbidden', 'Only Thekka admins can see firms.')
      return trx
        .selectFrom('organizations as o')
        .select((eb) => [
          'o.id',
          'o.name',
          'o.status',
          'o.created_at',
          jsonArrayFrom(eb.selectFrom('projects as p').select((e) => e.fn.countAll<number>().as('count')).whereRef('p.org_id', '=', 'o.id')).as('projects'),
          jsonArrayFrom(
            eb
              .selectFrom('memberships as m')
              .select((e) => ['m.user_id', 'm.role', profileOf(e)])
              .whereRef('m.org_id', '=', 'o.id')
              .orderBy('m.created_at'),
          ).as('memberships'),
        ])
        .orderBy('o.created_at', 'desc')
        .execute()
    })
    return c.json(rows)
  })

  .post('/platform/firms', valid('json', z.object({ firm_name: z.string().trim().min(2).max(120), owner_name: name, owner_email: email })), async (c) => {
    const b = c.req.valid('json')
    const password = tempPassword()
    const passwordHash = await hashPassword(password)
    const { rows } = await asUser(c.var.userId, (trx) =>
      sql<{ org_id: string }>`select org_id from app.create_firm(${b.firm_name}, ${b.owner_name}, ${b.owner_email}, ${passwordHash})`.execute(trx),
    )
    return c.json({ email: b.owner_email, password, org_id: rows[0].org_id }, 201)
  })

  .patch('/platform/firms/:orgId', valid('param', org), valid('json', z.object({ status: z.enum(['active', 'suspended']) })), async (c) => {
    await asUser(c.var.userId, (trx) => sql`select app.set_firm_status(${c.req.valid('param').orgId}, ${c.req.valid('json').status})`.execute(trx))
    return c.json({ ok: true })
  })

  // ---- Own profile and notifications ----

  .patch(
    '/profile',
    valid('json', z.object({ full_name: z.string().trim().max(120), avatar_path: z.string().max(300).nullable() }).partial().strict()),
    async (c) => {
      const changes = c.req.valid('json')
      if (!Object.keys(changes).length) throw new Fail(400, 'invalid_input', 'Nothing to change.')
      const old = await asUser(c.var.userId, async (trx) => {
        const before = await trx.selectFrom('profiles').select('avatar_path').where('id', '=', c.var.userId).executeTakeFirstOrThrow()
        await trx.updateTable('profiles').set(changes).where('id', '=', c.var.userId).execute()
        return before.avatar_path
      })
      // A new or removed photo: the old file goes (the path check keeps it inside their folder).
      if ('avatar_path' in changes && old && old !== changes.avatar_path) await removeStored('avatars', old)
      return c.json({ ok: true })
    },
  )

  .post(
    '/push/subscription',
    valid('json', z.object({ endpoint: pushEndpoint, p256dh: z.string().max(200), auth: z.string().max(100) })),
    async (c) => {
      const s = c.req.valid('json')
      await asUser(c.var.userId, (trx) => sql`select app.save_push_subscription(${s.endpoint}, ${s.p256dh}, ${s.auth})`.execute(trx))
      return c.json({ ok: true }, 201)
    },
  )

  .delete('/push/subscription', valid('json', z.object({ endpoint: z.string().max(1000) })), async (c) => {
    await asUser(c.var.userId, (trx) => trx.deleteFrom('push_subscriptions').where('endpoint', '=', c.req.valid('json').endpoint).execute())
    return c.json({ ok: true })
  })
