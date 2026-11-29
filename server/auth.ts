import { hash, verify } from '@node-rs/argon2'
import { createHash, randomBytes } from 'node:crypto'
import { Hono, type Context } from 'hono'
import { getConnInfo } from '@hono/node-server/conninfo'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import { createMiddleware } from 'hono/factory'
import { sql } from 'kysely'
import { z } from 'zod'
import { db } from './db/index'
import { asUser } from './db/scope'
import { Fail, valid } from './http'

export type Env = { Variables: { userId: string; tokenHash: Buffer; mustChangePassword: boolean } }

const COOKIE = 'thekka_session'
const MAX_AGE = 30 * 24 * 60 * 60

export const hashPassword = (password: string) => hash(password) // argon2id, library defaults (OWASP)
const tokenHash = (token: string) => createHash('sha256').update(token).digest()
// Verified against when the email is unknown, so both cases take the same time.
const dummyHash = hashPassword(randomBytes(16).toString('hex'))

export const password = z.string().min(8, 'weak_password').max(200)

/** Signed-in person for this request, from the session cookie; 401 otherwise. */
export const requireUser = createMiddleware<Env>(async (c, next) => {
  const token = getCookie(c, COOKIE)
  if (token) {
    const th = tokenHash(token)
    const { rows } = await sql<{ user_id: string; must_change_password: boolean }>`select * from app.session_user(${th})`.execute(db)
    if (rows[0]) {
      c.set('userId', rows[0].user_id)
      c.set('tokenHash', th)
      c.set('mustChangePassword', rows[0].must_change_password)
      return next()
    }
  }
  throw new Fail(401, 'not_signed_in', 'Log in again.')
})

/** A temporary password (set by someone else) only lets the person set their own. */
export const ownPasswordSet = createMiddleware<Env>(async (c, next) => {
  if (c.var.mustChangePassword) throw new Fail(403, 'password_change_required', 'Set your own password first.')
  return next()
})

// ponytail: in-memory limits for one server process. Move to a table if Thekka ever runs on several.
const attempts = new Map<string, number[]>()
// Forget keys with no failure in the last hour, so random emails can't grow the map forever.
setInterval(() => {
  const hourAgo = Date.now() - 60 * 60_000
  for (const [key, times] of attempts) if (!times.some((t) => t > hourAgo)) attempts.delete(key)
}, 10 * 60_000).unref()
function tooMany(key: string) {
  const now = Date.now()
  const recent = (attempts.get(key) ?? []).filter((t) => now - t < 60 * 60_000)
  attempts.set(key, recent)
  return recent.filter((t) => now - t < 60_000).length >= 5 || recent.length >= 20
}
function clientIp(c: Context) {
  // Behind the VPS reverse proxy (TRUST_PROXY=1) the real address is in X-Forwarded-For.
  const forwarded = process.env.TRUST_PROXY === '1' ? c.req.header('x-forwarded-for')?.split(',')[0]?.trim() : undefined
  try {
    return forwarded || getConnInfo(c).remote.address || '?'
  } catch {
    return forwarded || '?' // no socket (tests call the app directly)
  }
}

function startSession(c: Context, userId: string) {
  const token = randomBytes(32).toString('base64url')
  setCookie(c, COOKIE, token, {
    httpOnly: true,
    secure: process.env.SESSION_COOKIE_SECURE !== 'false',
    sameSite: 'Lax',
    path: '/',
    maxAge: MAX_AGE,
  })
  return sql`select app.session_create(${userId}, ${tokenHash(token)}, ${c.req.header('user-agent') ?? ''})`.execute(db)
}

// `platform`: the super admin login page (/superadmin). Super admins log in only there, everyone else only at /login.
const loginBody = z.object({ email: z.string().trim().max(254), password: z.string().max(200), platform: z.boolean().default(false) })

export const auth = new Hono<Env>()
  .post('/login', valid('json', loginBody), async (c) => {
    const { email, password: given, platform } = c.req.valid('json')
    const key = `${clientIp(c)}|${email.toLowerCase()}`
    if (tooMany(key)) throw new Fail(429, 'over_request_rate_limit', 'Too many attempts.')
    const { rows } = await sql<{ user_id: string; password_hash: string }>`select * from app.login_lookup(${email})`.execute(db)
    const ok = await verify(rows[0]?.password_hash ?? (await dummyHash), given)
    const userId = ok ? rows[0]?.user_id : undefined
    const admin =
      userId && (await asUser(userId, (trx) => trx.selectFrom('platform_admins').select('user_id').where('user_id', '=', userId).executeTakeFirst()))
    // A firm login on the super admin page looks like a wrong password, so that page gives nothing away.
    if (!userId || (platform && !admin)) {
      attempts.get(key)!.push(Date.now())
      throw new Fail(400, 'invalid_credentials', 'Email or password is wrong.')
    }
    if (!platform && admin) throw new Fail(403, 'use_superadmin_login', 'Super admin accounts log in on their own page.')
    attempts.delete(key)
    const previous = getCookie(c, COOKIE) // logging in again on this browser ends the old session
    if (previous) await sql`select app.session_delete(${tokenHash(previous)})`.execute(db)
    await startSession(c, rows[0].user_id)
    return c.json({ ok: true })
  })

  .post('/logout', async (c) => {
    const token = getCookie(c, COOKIE)
    if (token) await sql`select app.session_delete(${tokenHash(token)})`.execute(db)
    deleteCookie(c, COOKIE, { path: '/' })
    return c.json({ ok: true })
  })

  // Everything the app needs to know about the signed-in person.
  .get('/me', requireUser, async (c) => {
    const me = await asUser(c.var.userId, async (trx) => {
      const profile = await trx
        .selectFrom('profiles')
        .select(['id', 'email', 'full_name', 'must_change_password', 'avatar_path'])
        .where('id', '=', c.var.userId)
        .executeTakeFirstOrThrow()
      const memberships = await trx
        .selectFrom('memberships as m')
        .innerJoin('organizations as o', 'o.id', 'm.org_id')
        .select(['m.org_id', 'o.name as org_name', 'm.role', 'm.active', 'o.status as org_status'])
        .where('m.user_id', '=', c.var.userId)
        .orderBy('m.created_at')
        .execute()
      const platform = await trx.selectFrom('platform_admins').select('user_id').where('user_id', '=', c.var.userId).executeTakeFirst()
      return { profile, memberships, platformAdmin: Boolean(platform) }
    })
    return c.json({
      userId: me.profile.id,
      email: me.profile.email,
      fullName: me.profile.full_name,
      avatarUrl: me.profile.avatar_path ? `/api/files/avatars/${me.profile.avatar_path}` : null,
      mustChangePassword: me.profile.must_change_password,
      platformAdmin: me.platformAdmin,
      memberships: me.memberships.map((m) => ({
        orgId: m.org_id,
        orgName: m.org_name,
        role: m.role,
        active: m.active,
        orgStatus: m.org_status,
      })),
    })
  })

  // Own new password. Other devices are logged out; this one stays in.
  .post('/password', requireUser, valid('json', z.object({ password })), async (c) => {
    const { password: next } = c.req.valid('json')
    const current = await asUser(c.var.userId, async (trx) => {
      const { email } = await trx.selectFrom('profiles').select('email').where('id', '=', c.var.userId).executeTakeFirstOrThrow()
      const { rows } = await sql<{ password_hash: string }>`select password_hash from app.login_lookup(${email ?? ''})`.execute(trx)
      return rows[0]?.password_hash
    })
    if (current && (await verify(current, next))) throw new Fail(400, 'same_password', 'Choose a different password.')
    const newHash = await hashPassword(next)
    await asUser(c.var.userId, (trx) => sql`select app.change_own_password(${newHash}, ${c.var.tokenHash})`.execute(trx))
    return c.json({ ok: true })
  })
