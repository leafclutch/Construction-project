// The whole API against the local dev database (pnpm db:dev && pnpm db:migrate).
// Run: pnpm test:api
// Each run creates its own firms and people (through the API, like the app does) and removes
// them at the end. Requests go through the real Hono app with real session cookies, so
// sessions, route checks, RLS and column grants are all exercised.
import { hash } from '@node-rs/argon2'
import { randomBytes, randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

process.env.SESSION_COOKIE_SECURE = 'false'
process.env.FILES_DIR = `./.data/test-files-${process.pid}`
const { app } = await import('../server/app')
const { pushJob } = await import('../server/push')

const owner = new pg.Pool({ connectionString: process.env.MIGRATE_DATABASE_URL })
const run = randomBytes(3).toString('hex')
const password = randomBytes(12).toString('base64url')
const mail = (label: string) => `api-${label}-${run}@thekka.test`

type Person = { id: string; email: string; cookie: string }
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Res = { status: number; body: any }

async function login(email: string, pw: string) {
  const res = await app.request('/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-thekka': '1' },
    body: JSON.stringify({ email, password: pw }),
  })
  if (res.status !== 200) throw new Error(`login ${email}: ${res.status} ${await res.text()}`)
  return res.headers.get('set-cookie')!.split(';')[0]
}

/** One API call as this person. JSON in, status + parsed JSON out. */
async function call(who: Person | null, method: string, path: string, body?: unknown): Promise<Res> {
  const res = await app.request(`/api${path}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-thekka': '1', ...(who ? { cookie: who.cookie } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  return { status: res.status, body: text && res.headers.get('content-type')?.includes('json') ? JSON.parse(text) : text }
}

async function upload(who: Person, path: string, bytes: Uint8Array) {
  const res = await app.request(`/api/files/${path}`, { method: 'PUT', headers: { cookie: who.cookie, 'x-thekka': '1' }, body: bytes })
  return res.status
}

/** A login made straight in the database (what `pnpm admin:create` does). */
async function direct(label: string): Promise<Person> {
  const email = mail(label)
  const { rows } = await owner.query<{ id: string }>('insert into users (email, password_hash) values ($1, $2) returning id', [email, await hash(password)])
  await owner.query('insert into profiles (id, full_name, email) values ($1, $2, $3)', [rows[0].id, `Test ${label}`, email])
  return { id: rows[0].id, email, cookie: await login(email, password) }
}

/** First login with a temporary password: set our own, like the app forces. */
async function activate(email: string, temp: string): Promise<Person> {
  const p: Person = { id: '', email, cookie: await login(email, temp) }
  expect((await call(p, 'POST', '/auth/password', { password })).status).toBe(200)
  return { ...p, id: (await call(p, 'GET', '/auth/me')).body.userId }
}

/** A query as the app role with this person set, rolled back: proves the database itself refuses. */
async function asApp(userId: string, text: string, values: unknown[] = []) {
  const c = new pg.Client({ connectionString: process.env.DATABASE_URL })
  await c.connect()
  try {
    await c.query('begin')
    await c.query("select set_config('app.user_id', $1, true)", [userId])
    return await c.query(text, values)
  } finally {
    await c.query('rollback').catch(() => {})
    await c.end()
  }
}

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...randomBytes(64)])
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...randomBytes(64)])
const PDF = new TextEncoder().encode('%PDF-1.4\n%test\n')
const project = (name: string, contract_amount = 0) => ({ name, code: null, location: null, client_name: null, status: 'running', start_date: null, contract_amount })
const labour = (extra: object = {}) => ({ entry_date: '2026-11-20', category: 'Mason (Mistri)', worker_count: 4, daily_rate: 1500, remarks: 'Slab', ...extra })

let support: Person, ownerA: Person, ownerB: Person, staff: Person, admin: Person
let orgA: string, orgB: string, p1: string, p2: string, pB: string

beforeAll(async () => {
  support = await direct('support')
  await owner.query('insert into platform_admins (user_id) values ($1)', [support.id])

  const a = await call(support, 'POST', '/platform/firms', { firm_name: `Firm A ${run}`, owner_name: 'Owner A', owner_email: mail('owner-a') })
  const b = await call(support, 'POST', '/platform/firms', { firm_name: `Firm B ${run}`, owner_name: 'Owner B', owner_email: mail('owner-b') })
  orgA = a.body.org_id
  orgB = b.body.org_id
  ownerA = await activate(a.body.email, a.body.password)
  ownerB = await activate(b.body.email, b.body.password)

  p1 = (await call(ownerA, 'POST', `/orgs/${orgA}/projects`, project('Site One', 5_000_000))).body.id
  p2 = (await call(ownerA, 'POST', `/orgs/${orgA}/projects`, project('Site Two'))).body.id
  pB = (await call(ownerB, 'POST', `/orgs/${orgB}/projects`, project('B Site'))).body.id

  const s = await call(ownerA, 'POST', `/orgs/${orgA}/staff`, {
    full_name: 'Staff A',
    email: mail('staff'),
    role: 'site_staff',
    project_id: p1,
    permissions: ['labour.view', 'labour.add', 'materials.view'],
  })
  staff = await activate(s.body.email, s.body.password)
  const ad = await call(ownerA, 'POST', `/orgs/${orgA}/staff`, { full_name: 'Admin A', email: mail('admin'), role: 'admin' })
  admin = await activate(ad.body.email, ad.body.password)
}, 60_000)

afterAll(async () => {
  await owner.query('delete from organizations where id = any($1)', [[orgA, orgB].filter(Boolean)])
  await owner.query('delete from users where email like $1', [`api-%-${run}@thekka.test`])
  await owner.end()
  await rm(process.env.FILES_DIR!, { recursive: true, force: true })
}, 60_000)

describe('login and sessions', () => {
  it('logs in, knows who you are, and logs out for good', async () => {
    const me = await call(ownerA, 'GET', '/auth/me')
    expect(me.body).toMatchObject({ userId: ownerA.id, email: ownerA.email, platformAdmin: false, mustChangePassword: false })
    expect(me.body.memberships).toEqual([{ orgId: orgA, orgName: `Firm A ${run}`, role: 'owner', active: true, orgStatus: 'active' }])
    expect((await call(support, 'GET', '/auth/me')).body.platformAdmin).toBe(true)

    const temp = { ...ownerA, cookie: await login(ownerA.email.toUpperCase(), password) } // email case does not matter
    expect((await call(temp, 'POST', '/auth/logout')).status).toBe(200)
    expect((await call(temp, 'GET', '/auth/me')).body.code).toBe('not_signed_in')
    expect((await call(ownerA, 'GET', '/auth/me')).status).toBe(200) // other sessions unaffected
  })

  it('wrong password, unknown email and no cookie all get the same answers', async () => {
    const wrong = await call(null, 'POST', '/auth/login', { email: ownerA.email, password: 'not-the-password' })
    const unknown = await call(null, 'POST', '/auth/login', { email: mail('nobody'), password })
    expect(wrong).toEqual({ status: 400, body: { code: 'invalid_credentials', message: 'Email or password is wrong.' } })
    expect(unknown).toEqual(wrong)
    expect((await call(null, 'GET', `/orgs/${orgA}/projects`)).status).toBe(401)
    expect((await call({ ...ownerA, cookie: 'thekka_session=forged' }, 'GET', '/auth/me')).status).toBe(401)
  })

  it('super admins log in only on their own page, everyone else only on the normal one', async () => {
    const asLogin = (email: string, platform?: boolean) => call(null, 'POST', '/auth/login', { email, password, platform })
    expect((await asLogin(support.email)).body.code).toBe('use_superadmin_login')
    expect((await asLogin(support.email, true)).status).toBe(200)
    expect((await asLogin(ownerA.email, true)).body.code).toBe('invalid_credentials') // the page gives nothing away
    expect((await asLogin(ownerA.email, false)).status).toBe(200)
  })

  it('stops guessing after 5 tries a minute', async () => {
    const email = mail('guess')
    for (let i = 0; i < 5; i++) await call(null, 'POST', '/auth/login', { email, password: 'x' })
    expect((await call(null, 'POST', '/auth/login', { email, password: 'x' })).body.code).toBe('over_request_rate_limit')
  })

  it('refuses changes without the app header (CSRF)', async () => {
    const res = await app.request('/api/auth/logout', { method: 'POST', headers: { cookie: ownerA.cookie } })
    expect(res.status).toBe(403)
    expect((await call(ownerA, 'GET', '/auth/me')).status).toBe(200)
  })

  it('a temporary password opens nothing until the person sets their own', async () => {
    const s = await call(ownerA, 'POST', `/orgs/${orgA}/staff`, { full_name: 'New Staff', email: mail('new'), role: 'site_staff', project_id: p1, permissions: ['labour.view'] })
    expect(s.body.password).toMatch(/^[a-zA-Z2-9]{4}-[a-zA-Z2-9]{4}-[a-zA-Z2-9]{4}$/)
    const p: Person = { id: s.body.user_id, email: s.body.email, cookie: await login(s.body.email, s.body.password) }
    expect((await call(p, 'GET', '/auth/me')).body.mustChangePassword).toBe(true)
    expect((await call(p, 'GET', `/orgs/${orgA}/projects`)).body.code).toBe('password_change_required')
    expect((await call(p, 'GET', `/files/avatars/${p.id}/x.jpg`)).body.code).toBe('password_change_required')

    expect((await call(p, 'POST', '/auth/password', { password: 'short' })).body.code).toBe('weak_password')
    expect((await call(p, 'POST', '/auth/password', { password: s.body.password })).body.code).toBe('same_password')
    const phone = { ...p, cookie: await login(p.email, s.body.password) }
    expect((await call(p, 'POST', '/auth/password', { password })).status).toBe(200)

    expect((await call(p, 'GET', `/orgs/${orgA}/projects`)).body.map((x: { id: string }) => x.id)).toEqual([p1])
    expect((await call(phone, 'GET', '/auth/me')).status).toBe(401) // other devices logged out
    await expect(login(p.email, s.body.password)).rejects.toThrow()
  })

  it('the app role sees nothing without a signed-in person, and cannot touch logins', async () => {
    const c = new pg.Client({ connectionString: process.env.DATABASE_URL })
    await c.connect()
    try {
      expect((await c.query('select count(*)::int n from projects')).rows[0].n).toBe(0)
      expect((await c.query('select count(*)::int n from profiles')).rows[0].n).toBe(0)
      await expect(c.query('select * from users')).rejects.toMatchObject({ code: '42501' })
      await expect(c.query('select * from sessions')).rejects.toMatchObject({ code: '42501' })
      await expect(c.query('insert into platform_admins (user_id) values ($1)', [ownerA.id])).rejects.toMatchObject({ code: '42501' })
    } finally {
      await c.end()
    }
  })
})

describe('accounts', () => {
  it('the same email cannot be used twice, in any case', async () => {
    const r = await call(ownerA, 'POST', `/orgs/${orgA}/staff`, { full_name: 'Again', email: staff.email.toUpperCase(), role: 'site_staff' })
    expect(r).toMatchObject({ status: 409, body: { code: 'email_exists' } })
  })

  it('only the super admin creates or suspends firms', async () => {
    const firm = { firm_name: 'Nope', owner_name: 'Nope', owner_email: mail('nope') }
    expect((await call(ownerA, 'POST', '/platform/firms', firm)).body.code).toBe('forbidden')
    expect((await call(staff, 'POST', '/platform/firms', firm)).body.code).toBe('forbidden')
    expect((await call(ownerA, 'GET', '/platform/firms')).status).toBe(403)
    expect((await call(ownerA, 'PATCH', `/platform/firms/${orgA}`, { status: 'suspended' })).status).toBe(403)
    expect((await owner.query('select 1 from users where email = $1', [mail('nope')])).rowCount).toBe(0)
  })

  it('staff are created straight onto a project with their permissions', async () => {
    const team = (await call(ownerA, 'GET', `/projects/${p1}/team`)).body
    expect(team.find((m: { user_id: string }) => m.user_id === staff.id)).toEqual({
      user_id: staff.id,
      permissions: ['labour.view', 'labour.add', 'materials.view'],
      memberships: { active: true, profiles: { full_name: 'Staff A', email: staff.email } },
    })
  })

  it('bad permission names are refused and nothing is left behind', async () => {
    const r = await call(ownerA, 'POST', `/orgs/${orgA}/staff`, { full_name: 'Bad', email: mail('bad'), role: 'site_staff', project_id: p1, permissions: ['labour.fly'] })
    expect(r.status).toBe(400)
    expect((await owner.query('select 1 from users where email = $1', [mail('bad')])).rowCount).toBe(0)
  })

  it('staff cannot add people or reset passwords; admins cannot add admins', async () => {
    expect((await call(staff, 'POST', `/orgs/${orgA}/staff`, { full_name: 'X', email: mail('x1'), role: 'site_staff' })).status).toBe(403)
    expect((await call(staff, 'POST', `/orgs/${orgA}/staff/${admin.id}/reset-password`)).status).toBe(403)
    expect((await call(admin, 'POST', `/orgs/${orgA}/staff`, { full_name: 'X', email: mail('x2'), role: 'admin' })).body.code).toBe('forbidden')
    expect((await call(admin, 'POST', `/orgs/${orgA}/staff/${ownerA.id}/reset-password`)).status).toBe(403)
    expect((await call(ownerA, 'POST', `/orgs/${orgA}/staff/${ownerA.id}/reset-password`)).body.code).toBe('invalid_input')
  })

  it('a reset gives a new temporary password and logs the person out everywhere', async () => {
    const s = await call(ownerA, 'POST', `/orgs/${orgA}/staff`, { full_name: 'Reset Me', email: mail('reset'), role: 'site_staff' })
    const p = await activate(s.body.email, s.body.password)
    const r = await call(ownerA, 'POST', `/orgs/${orgA}/staff/${p.id}/reset-password`)
    expect(r.body.email).toBe(p.email)
    expect((await call(p, 'GET', '/auth/me')).status).toBe(401)
    await expect(login(p.email, password)).rejects.toThrow()
    expect((await activate(p.email, r.body.password)).id).toBe(p.id)
    // The super admin resets owners.
    const o = await call(support, 'POST', `/orgs/${orgB}/staff/${ownerB.id}/reset-password`)
    ownerB = await activate(ownerB.email, o.body.password)
  })
})

describe('project scoping and permissions', () => {
  it('staff see only the projects they are added to; the owner sees all', async () => {
    expect((await call(staff, 'GET', `/orgs/${orgA}/projects`)).body.map((p: { id: string }) => p.id)).toEqual([p1])
    expect((await call(ownerA, 'GET', `/orgs/${orgA}/projects`)).body.map((p: { id: string }) => p.id).sort()).toEqual([p1, p2].sort())
  })

  it('staff cannot read or add records of a project they are not on', async () => {
    expect((await call(ownerA, 'POST', `/projects/${p2}/records/labour`, labour())).status).toBe(201)
    expect((await call(staff, 'GET', `/projects/${p2}/records/labour`)).body).toEqual([])
    expect((await call(staff, 'POST', `/projects/${p2}/records/labour`, labour())).status).toBe(404)
  })

  it('staff see only themselves in the team; the owner sees everyone', async () => {
    expect((await call(staff, 'GET', `/projects/${p1}/team`)).body.map((m: { user_id: string }) => m.user_id)).toEqual([staff.id])
    expect((await call(ownerA, 'GET', `/projects/${p1}/team`)).body.length).toBeGreaterThan(1)
  })

  it('add without edit/delete: can add, cannot change or remove', async () => {
    const r = await call(staff, 'POST', `/projects/${p1}/records/labour`, labour())
    expect(r.status).toBe(201)
    expect(r.body).toMatchObject({ created_by: staff.id, org_id: orgA, total_wage: 6000 })
    expect((await call(staff, 'PATCH', `/records/labour/${r.body.id}`, { worker_count: 5 })).body.code).toBe('42501')
    expect((await call(staff, 'DELETE', `/records/labour/${r.body.id}`)).status).toBe(403)
    expect((await call(staff, 'GET', `/projects/${p1}/records/labour`)).body.some((x: { id: string }) => x.id === r.body.id)).toBe(true)
  })

  it('a module without permission is closed: BOQ, bills and drawings', async () => {
    expect((await call(ownerA, 'POST', `/projects/${p1}/records/boq`, { description: 'PCC', unit: 'm3', quantity: 2, rate: 100 })).status).toBe(201)
    expect((await call(staff, 'GET', `/projects/${p1}/records/boq`)).body).toEqual([])
    expect((await call(staff, 'POST', `/projects/${p1}/records/boq`, { description: 'PCC', unit: 'm3', quantity: 2, rate: 100 })).status).toBe(403)
    const bill = { bill_date: '2026-11-20', bill_no: `S-${run}`, supplier_name: 'Shop', supplier_pan: '123456789', taxable_amount: 100, vat_included: true }
    expect((await call(staff, 'POST', `/projects/${p1}/records/bills`, bill)).status).toBe(403)
  })

  it('turning on edit lets the staff member edit', async () => {
    const r = await call(staff, 'POST', `/projects/${p1}/records/labour`, labour())
    await call(ownerA, 'PATCH', `/projects/${p1}/team/${staff.id}`, { permissions: ['labour.view', 'labour.add', 'labour.edit', 'materials.view'] })
    expect((await call(staff, 'PATCH', `/records/labour/${r.body.id}`, { worker_count: 5 })).body.total_wage).toBe(7500)
    await call(ownerA, 'PATCH', `/projects/${p1}/team/${staff.id}`, { permissions: ['labour.view', 'labour.add', 'materials.view'] })
  })

  it('money needs money.view', async () => {
    const first = (who: Person) => call(who, 'GET', `/orgs/${orgA}/projects`).then((r) => r.body.find((p: { id: string }) => p.id === p1))
    expect((await first(staff)).finance).toBeNull()
    expect((await first(ownerA)).finance).toEqual({ contract_amount: 5_000_000, billed_amount: 0 })
    await call(ownerA, 'PATCH', `/projects/${p1}/team/${staff.id}`, { permissions: ['labour.view', 'labour.add', 'materials.view', 'money.view'] })
    expect((await first(staff)).finance).toEqual({ contract_amount: 5_000_000, billed_amount: 0 })
    expect((await first(staff)).permissions).toContain('money.view')
    expect((await call(staff, 'PATCH', `/projects/${p1}/finance`, { billed_amount: 1 })).status).toBe(403)
    await call(ownerA, 'PATCH', `/projects/${p1}/team/${staff.id}`, { permissions: ['labour.view', 'labour.add', 'materials.view'] })
  })

  it('unknown permissions are refused by the API and by the database', async () => {
    expect((await call(ownerA, 'PATCH', `/projects/${p1}/team/${staff.id}`, { permissions: ['labour.fly'] })).status).toBe(400)
    await expect(asApp(ownerA.id, "update project_members set permissions = '{labour.fly}' where user_id = $1", [staff.id])).rejects.toMatchObject({ code: '23514' })
  })

  it('an empty change is a 400, not a server error', async () => {
    for (const body of ['', '{bad']) {
      const res = await app.request(`/api/orgs/${orgA}/projects`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-thekka': '1', cookie: ownerA.cookie }, body })
      expect([res.status, ((await res.json()) as { code: string }).code]).toEqual([400, 'invalid_input'])
    }
    expect((await call(ownerA, 'PATCH', `/projects/${p1}`, {})).status).toBe(400)
    expect((await call(ownerA, 'PATCH', `/projects/${p1}/finance`, {})).status).toBe(400)
  })

  it('unknown modules and buckets are 404, even names every object has', async () => {
    for (const name of ['nope', 'constructor', '__proto__', 'toString']) {
      expect((await call(ownerA, 'GET', `/projects/${p1}/records/${name}`)).status).toBe(404)
      expect((await call(ownerA, 'PATCH', `/records/${name}/${p1}`, { title: 'x' })).status).toBe(404)
      expect((await call(ownerA, 'GET', `/files/${name}/${orgA}/${p1}/a.pdf`)).status).toBe(404)
    }
  })

  it('staff cannot give themselves permissions, join projects or promote themselves', async () => {
    expect((await call(staff, 'PATCH', `/projects/${p1}/team/${staff.id}`, { permissions: ['labour.edit'] })).status).toBe(403)
    expect((await call(staff, 'POST', `/projects/${p2}/team`, { user_id: staff.id, permissions: [] })).status).toBe(404)
    expect((await call(staff, 'PATCH', `/orgs/${orgA}/staff/${staff.id}`, { role: 'admin' })).status).toBe(403)
    await expect(asApp(staff.id, "insert into memberships (org_id, user_id, role) values ($1, $2, 'owner')", [orgB, staff.id])).rejects.toMatchObject({ code: '42501' })
  })

  it('VAT and steel maths is done by the database', async () => {
    const bill = { bill_date: '2026-11-20', bill_no: `M-${run}`, supplier_name: 'Shop', supplier_pan: '123456789', taxable_amount: 1000, vat_included: true }
    expect((await call(ownerA, 'POST', `/projects/${p1}/records/bills`, bill)).body).toMatchObject({ vat_amount: 130, gross_amount: 1130 })
    const steel = await call(ownerA, 'POST', `/projects/${p1}/records/steel`, { member: 'Column C1', bar_dia_mm: 12, bar_count: 10, cut_length_m: 3 })
    expect(steel.body).toMatchObject({ unit_weight: 0.889, total_weight_kg: 26.67 })
    expect((await call(ownerA, 'POST', `/projects/${p1}/records/steel`, { member: 'C', bar_dia_mm: 13, bar_count: 1, cut_length_m: 1 })).status).toBe(400)
  })

  it('nobody can forge who recorded an entry or move it to another firm', async () => {
    expect((await call(staff, 'POST', `/projects/${p1}/records/labour`, labour({ created_by: ownerA.id }))).status).toBe(400)
    expect((await call(staff, 'POST', `/projects/${p1}/records/labour`, labour({ org_id: orgB }))).status).toBe(400)
    await expect(asApp(ownerA.id, 'update labour_entries set created_by = $1', [staff.id])).rejects.toMatchObject({ code: '42501' })
    await expect(asApp(ownerA.id, 'update labour_entries set org_id = $1', [orgB])).rejects.toMatchObject({ code: '42501' })
  })
})

describe('turning access off', () => {
  it('a turned-off member loses data access at once, and can be turned back on', async () => {
    expect((await call(ownerA, 'PATCH', `/orgs/${orgA}/staff/${staff.id}`, { active: false })).status).toBe(200)
    expect((await call(staff, 'GET', `/orgs/${orgA}/projects`)).body).toEqual([])
    expect((await call(staff, 'GET', `/projects/${p1}/records/labour`)).body).toEqual([])
    expect((await call(staff, 'GET', '/auth/me')).body.memberships[0].active).toBe(false)
    await call(ownerA, 'PATCH', `/orgs/${orgA}/staff/${staff.id}`, { active: true })
    expect((await call(staff, 'GET', `/orgs/${orgA}/projects`)).body.length).toBe(1)
  })

  it('admins cannot turn off the owner or themselves', async () => {
    expect((await call(admin, 'PATCH', `/orgs/${orgA}/staff/${ownerA.id}`, { active: false })).status).toBe(403)
    expect((await call(admin, 'PATCH', `/orgs/${orgA}/staff/${admin.id}`, { active: false })).status).toBe(403)
  })

  it('a suspended firm sees nothing until it is turned back on', async () => {
    expect((await call(support, 'PATCH', `/platform/firms/${orgB}`, { status: 'suspended' })).status).toBe(200)
    expect((await call(ownerB, 'GET', `/orgs/${orgB}/projects`)).body).toEqual([])
    expect((await call(ownerB, 'POST', `/orgs/${orgB}/projects`, project('During pause'))).status).toBe(403)
    expect((await call(ownerB, 'GET', '/auth/me')).body.memberships[0].orgStatus).toBe('suspended')
    await call(support, 'PATCH', `/platform/firms/${orgB}`, { status: 'active' })
    expect((await call(ownerB, 'GET', `/orgs/${orgB}/projects`)).body.length).toBe(1)
  })
})

describe('super admin (support)', () => {
  it('reads every firm', async () => {
    const firms = (await call(support, 'GET', '/platform/firms')).body
    const a = firms.find((f: { id: string }) => f.id === orgA)
    expect(a.projects).toEqual([{ count: 2 }])
    expect(a.memberships.find((m: { role: string }) => m.role === 'owner').profiles.email).toBe(ownerA.email)
    expect(firms.some((f: { id: string }) => f.id === orgB)).toBe(true)
    expect((await call(support, 'GET', `/orgs/${orgA}/projects`)).body.length).toBe(2)
    expect((await call(support, 'GET', `/projects/${p1}/records/labour`)).body.length).toBeGreaterThan(0)
  })

  it('never writes firm records', async () => {
    expect((await call(support, 'POST', `/projects/${p1}/records/labour`, labour())).status).toBe(403)
    expect((await call(support, 'PATCH', `/projects/${p1}`, { name: 'Hacked' })).status).toBe(403)
    expect((await call(support, 'DELETE', `/projects/${p1}`)).status).toBe(403)
    expect((await call(support, 'POST', `/orgs/${orgA}/staff`, { full_name: 'X', email: mail('x3'), role: 'site_staff' })).status).toBe(403)
  })
})

describe('tenant isolation', () => {
  it('another firm sees nothing of firm A', async () => {
    expect((await call(ownerB, 'GET', `/orgs/${orgA}/projects`)).body).toEqual([])
    expect((await call(ownerB, 'GET', `/projects/${p1}/records/labour`)).body).toEqual([])
    expect((await call(ownerB, 'GET', `/projects/${p1}/summary`)).status).toBe(404)
    expect((await call(ownerB, 'GET', `/orgs/${orgA}/staff`)).body).toEqual([])
    expect((await call(ownerB, 'GET', `/projects/${p1}/team`)).body).toEqual([])
    expect((await call(ownerA, 'GET', `/projects/${pB}/summary`)).status).toBe(404) // and the other way round
  })

  it('another firm cannot write into firm A', async () => {
    const row = (await call(ownerA, 'POST', `/projects/${p1}/records/labour`, labour())).body
    expect((await call(ownerB, 'POST', `/projects/${p1}/records/labour`, labour())).status).toBe(404)
    expect((await call(ownerB, 'PATCH', `/records/labour/${row.id}`, { worker_count: 1 })).status).toBe(403)
    expect((await call(ownerB, 'DELETE', `/records/labour/${row.id}`)).status).toBe(403)
    expect((await call(ownerB, 'POST', `/orgs/${orgA}/projects`, project('Intruder'))).status).toBe(403)
    expect((await call(ownerB, 'POST', `/orgs/${orgA}/staff`, { full_name: 'X', email: mail('x4'), role: 'site_staff' })).status).toBe(403)
    // A firm B row pointing at firm A's project breaks the composite key.
    await expect(
      asApp(ownerB.id, "insert into labour_entries (org_id, project_id, category, worker_count, daily_rate, remarks) values ($1, $2, 'X', 1, 1, 'x')", [orgB, p1]),
    ).rejects.toMatchObject({ code: '23503' })
  })

  it('files follow project permissions', async () => {
    const receipt = `receipts/${orgA}/${p1}/${randomUUID()}-challan.jpg`
    expect(await upload(ownerA, receipt, JPEG)).toBe(201)
    expect(await upload(ownerA, receipt, JPEG)).toBe(409) // a retry keeps the first copy
    const got = await app.request(`/api/files/${receipt}`, { headers: { cookie: staff.cookie } })
    expect(got.status).toBe(200) // staff have materials.view
    expect(got.headers.get('content-type')).toBe('image/jpeg')
    expect(new Uint8Array(await got.arrayBuffer())).toEqual(JPEG)
    expect((await call(ownerB, 'GET', `/files/${receipt}`)).status).toBe(404)
    expect((await call(support, 'GET', `/files/${receipt}`)).status).toBe(200)
    expect((await call(staff, 'DELETE', `/files/${receipt}`)).status).toBe(403)

    expect(await upload(staff, `drawings/${orgA}/${p1}/${randomUUID()}-plan.pdf`, PDF)).toBe(403) // no drawings.add
    expect(await upload(ownerA, `drawings/${orgA}/${p1}/${randomUUID()}-plan.pdf`, PDF)).toBe(201)
    expect(await upload(ownerA, `receipts/${orgA}/${p1}/${randomUUID()}-fake.jpg`, new TextEncoder().encode('<script>'))).toBe(415)
    expect(await upload(ownerB, `receipts/${orgA}/${p1}/${randomUUID()}-x.jpg`, JPEG)).toBe(403)
    expect(await upload(ownerA, `receipts/${orgA}/${p1}/../../x.jpg`, JPEG)).toBe(400)
  })

  it('a record can only point at a file in its own project, and deleting it removes the file', async () => {
    const path = `${orgA}/${p1}/${randomUUID()}-bill.png`
    expect(await upload(ownerA, `receipts/${path}`, PNG)).toBe(201)
    const bill = { bill_date: '2026-11-21', bill_no: `F-${run}`, supplier_name: 'Shop', supplier_pan: '123456789', taxable_amount: 10, vat_included: false }
    expect((await call(ownerA, 'POST', `/projects/${p2}/records/bills`, { ...bill, file_path: path })).status).toBe(400)
    const row = (await call(ownerA, 'POST', `/projects/${p1}/records/bills`, { ...bill, file_path: path })).body
    expect((await call(ownerA, 'DELETE', `/records/bills/${row.id}`)).status).toBe(200)
    expect((await call(ownerA, 'GET', `/files/receipts/${path}`)).status).toBe(404)
  })

  it('project summaries only count what the person may see', async () => {
    const mine = (await call(staff, 'GET', `/projects/${p1}/summary`)).body
    const all = (await call(ownerA, 'GET', `/projects/${p1}/summary`)).body
    expect(all.vat_bill_count).toBeGreaterThan(0)
    expect(mine.vat_bill_count).toBe(0) // no bills.view
    expect(mine.boq_total).toBe(0)
    expect(mine.man_days).toBeGreaterThan(0)
  })
})

describe('profile photos', () => {
  it('each person reads and writes only their own photo', async () => {
    const path = `${staff.id}/${randomUUID()}.png`
    expect(await upload(staff, `avatars/${path}`, PNG)).toBe(201)
    expect((await call(staff, 'PATCH', '/profile', { avatar_path: path })).status).toBe(200)
    expect((await call(staff, 'GET', '/auth/me')).body.avatarUrl).toBe(`/api/files/avatars/${path}`)
    expect((await call(staff, 'GET', `/files/avatars/${path}`)).status).toBe(200)
    expect((await call(ownerA, 'GET', `/files/avatars/${path}`)).status).toBe(404)
    expect(await upload(ownerA, `avatars/${staff.id}/${randomUUID()}.png`, PNG)).toBe(403)
    expect((await call(ownerA, 'PATCH', '/profile', { avatar_path: path })).status).toBe(400) // not their folder
    expect((await call(staff, 'DELETE', `/files/avatars/${path}`)).status).toBe(200)
  })
})

describe('offline saves and notifications', () => {
  it('a record sent twice with its own id is saved once', async () => {
    const id = randomUUID()
    const first = await call(staff, 'POST', `/projects/${p1}/records/labour`, labour({ id }))
    const again = await call(staff, 'POST', `/projects/${p1}/records/labour`, labour({ id }))
    expect([first.status, again.status]).toEqual([201, 200])
    expect(again.body.id).toBe(id)
    expect((await owner.query('select count(*)::int n from labour_entries where id = $1', [id])).rows[0].n).toBe(1)
    // A different bill with the same number and PAN is a real clash, not a retry.
    const bill = { bill_date: '2026-11-20', bill_no: `M-${run}`, supplier_name: 'Shop', supplier_pan: '123456789', taxable_amount: 1, vat_included: true }
    expect((await call(ownerA, 'POST', `/projects/${p1}/records/bills`, { ...bill, id: randomUUID() })).body.code).toBe('23505')
  })

  it('push subscriptions: own rows only, and a shared phone moves to the new person', async () => {
    const sub = { endpoint: `https://fcm.googleapis.com/fcm/send/test-${run}`, p256dh: 'key', auth: 'auth' }
    expect((await call(ownerA, 'POST', '/push/subscription', sub)).status).toBe(201)
    expect((await call(ownerB, 'POST', '/push/subscription', { ...sub, endpoint: `${sub.endpoint}-b` })).status).toBe(201)
    expect((await owner.query('select user_id from push_subscriptions where endpoint = $1', [sub.endpoint])).rows).toEqual([{ user_id: ownerA.id }])
    expect((await call(admin, 'POST', '/push/subscription', sub)).status).toBe(201)
    expect((await owner.query('select user_id from push_subscriptions where endpoint = $1', [sub.endpoint])).rows).toEqual([{ user_id: admin.id }])
    await call(ownerA, 'POST', '/push/subscription', sub) // back to the owner for the next test
    // The server POSTs to the endpoint: never plain http, an inside address or a look-alike host.
    for (const endpoint of ['http://fcm.googleapis.com/x', 'https://127.0.0.1:5432/x', 'http://localhost:8787/api/health', 'https://fcm.googleapis.com.evil.test/x', 'https://evilfcm.googleapis.com.test/x']) {
      expect(await call(ownerB, 'POST', '/push/subscription', { ...sub, endpoint })).toMatchObject({ status: 400, body: { code: 'push_service' } })
    }
    expect((await call(ownerB, 'POST', '/push/subscription', { ...sub, endpoint: `https://updates.push.services.mozilla.com/wpush/v2/${run}` })).status).toBe(201)
  })

  it('a staff entry notifies their own firm owners/admins; an owner entry notifies nobody', async () => {
    const mineRow = (await call(staff, 'POST', `/projects/${p1}/records/labour`, labour())).body
    const jobs = await pushJob(staff.id, 'labour_entries', mineRow.id)
    expect(jobs.map((j) => j.endpoint)).toEqual([`https://fcm.googleapis.com/fcm/send/test-${run}`]) // not firm B's
    expect(jobs[0]).toMatchObject({ project_name: 'Site One', author_name: 'Staff A' })
    const ownerRow = (await call(ownerA, 'POST', `/projects/${p1}/records/labour`, labour())).body
    expect(await pushJob(ownerA.id, 'labour_entries', ownerRow.id)).toEqual([])
    expect(await pushJob(staff.id, 'labour_entries', ownerRow.id)).toEqual([]) // not their row
  })

  it('a person can only forget subscriptions inside their own firm', async () => {
    const { rows } = await owner.query<{ id: string }>('select id from push_subscriptions where user_id = $1', [ownerA.id])
    await asApp(ownerB.id, 'select app.push_forget($1::uuid[])', [rows.map((r) => r.id)]).then(() => {})
    expect((await owner.query('select count(*)::int n from push_subscriptions where user_id = $1', [ownerA.id])).rows[0].n).toBe(1)
  })
})
