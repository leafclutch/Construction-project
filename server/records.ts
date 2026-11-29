import { Hono } from 'hono'
import type { Kysely } from 'kysely'
import { z } from 'zod'
import type { Env } from './auth'
import { asUser, type Trx } from './db/scope'
import { removeStored, type Bucket } from './files'
import { Fail, valid } from './http'
import { notifyAdded, type PushTable } from './push'

// The six project ledgers. Writable fields are the column grants in 0001_init.sql; the
// database checks the values and RLS checks the permission, so the schemas here only
// shape the request. Lists come back sorted the way the pages show them.

const day = z.iso.date()
const money = z.number().finite()
const text = (max: number) => z.string().trim().min(1).max(max)

type Module = {
  table: 'labour_entries' | 'material_entries' | 'vat_bills' | 'bbs_items' | 'boq_items' | 'drawings'
  fields: z.ZodRawShape // editable fields
  addOnly?: z.ZodRawShape // set when adding, never changed
  file?: { bucket: Bucket; column: string }
  filters?: string[]
  order: [string, 'asc' | 'desc'][]
  offline?: boolean // can be added offline: client sends the id, a repeat is not an error
}

const MODULES: Record<string, Module> = {
  labour: {
    table: 'labour_entries',
    fields: { entry_date: day, category: text(60), worker_count: z.number().int(), daily_rate: money, remarks: text(300) },
    filters: ['entry_date', 'category'],
    order: [['entry_date', 'desc'], ['created_at', 'desc']],
    offline: true,
  },
  materials: {
    table: 'material_entries',
    fields: { entry_date: day, material: text(100), quantity: money, unit: text(30), supplier: z.string().trim().max(300).nullable() },
    file: { bucket: 'receipts', column: 'challan_path' },
    filters: ['material'],
    order: [['entry_date', 'desc'], ['created_at', 'desc']],
    offline: true,
  },
  bills: {
    table: 'vat_bills',
    fields: {
      bill_date: day,
      bill_no: text(60),
      supplier_name: text(200),
      supplier_pan: z.string().regex(/^[0-9]{9}$/),
      taxable_amount: money,
      vat_included: z.boolean(),
    },
    file: { bucket: 'receipts', column: 'file_path' },
    order: [['bill_date', 'desc'], ['created_at', 'desc']],
    offline: true,
  },
  steel: {
    table: 'bbs_items',
    fields: { member: text(200), bar_dia_mm: z.number().int(), bar_count: z.number().int(), cut_length_m: money },
    order: [['created_at', 'asc']],
    offline: true,
  },
  boq: {
    table: 'boq_items',
    fields: { description: text(1000), unit: text(20), quantity: money, rate: money },
    order: [['created_at', 'asc']],
  },
  drawings: {
    table: 'drawings',
    fields: { title: text(200), category: z.enum(['structural', 'architectural', 'mep', 'as_built']) },
    addOnly: { file_name: text(200), file_size: z.number().int().positive(), mime_type: text(100) },
    file: { bucket: 'drawings', column: 'file_path' },
    order: [['created_at', 'desc']],
  },
}

const moduleOf = (name: string) => {
  if (!Object.hasOwn(MODULES, name)) throw new Fail(404, 'not_found', 'Not found.') // not "constructor" etc.
  return MODULES[name]
}

// One schema per module and action, built once.
const SCHEMAS = Object.fromEntries(
  Object.entries(MODULES).map(([name, m]) => {
    const add = z
      .object({
        ...m.fields,
        ...m.addOnly,
        ...(m.offline ? { id: z.uuid().optional() } : {}),
        ...(m.file ? { [m.file.column]: z.string().max(300).nullable().optional() } : {}),
      })
      .strict()
    return [name, { add, edit: z.object(m.fields).partial().strict() }]
  }),
)

// The tables differ per module, so these queries are untyped; the schemas above are the contract.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const loose = (trx: Trx) => trx as unknown as Kysely<any>

const projectOrg = async (trx: Trx, projectId: string) => {
  const p = await trx.selectFrom('projects').select('org_id').where('id', '=', projectId).executeTakeFirst()
  if (!p) throw new Fail(404, 'not_found', 'Project not found.')
  return p.org_id
}

const params = z.object({ projectId: z.uuid(), module: z.string() })
const rowParams = z.object({ module: z.string(), id: z.uuid() })

export const records = new Hono<Env>()
  // ponytail: whole ledger in one response (a site has hundreds of rows). Page it past ~5k.
  .get('/projects/:projectId/records/:module', valid('param', params), async (c) => {
    const { projectId, module } = c.req.valid('param')
    const m = moduleOf(module)
    const filters = Object.entries(c.req.query()).filter(([k, v]) => m.filters?.includes(k) && v)
    const rows = await asUser(c.var.userId, (trx) => {
      let q = loose(trx).selectFrom(m.table).selectAll().where('project_id', '=', projectId)
      for (const [k, v] of filters) q = q.where(k, '=', v)
      for (const [col, dir] of m.order) q = q.orderBy(col, dir)
      return q.execute()
    })
    return c.json(rows)
  })

  .post('/projects/:projectId/records/:module', valid('param', params), async (c) => {
    const { projectId, module } = c.req.valid('param')
    const m = moduleOf(module)
    const parsed = SCHEMAS[module].add.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) throw new Fail(400, 'invalid_input', 'Some values are not valid.')
    const input = parsed.data as Record<string, unknown> & { id?: string }
    try {
      const row = await asUser(c.var.userId, async (trx) => {
        const orgId = await projectOrg(trx, projectId)
        // A record may only point at a file inside its own project's folder.
        const path = m.file && input[m.file.column]
        if (path && !String(path).startsWith(`${orgId}/${projectId}/`)) throw new Fail(400, 'invalid_input', 'Check the file.')
        return loose(trx)
          .insertInto(m.table)
          .values({ ...input, org_id: orgId, project_id: projectId })
          .returningAll()
          .executeTakeFirstOrThrow()
      })
      if (m.offline) void notifyAdded(c.var.userId, m.table as PushTable, row.id)
      return c.json(row, 201)
    } catch (e) {
      // Sent twice (offline retry): the first one went through, so this one has too.
      if (m.offline && input.id && (e as { code?: string }).code === '23505') {
        const saved = await asUser(c.var.userId, (trx) => loose(trx).selectFrom(m.table).selectAll().where('id', '=', input.id).executeTakeFirst())
        if (saved) return c.json(saved, 200)
      }
      throw e
    }
  })

  .patch('/records/:module/:id', valid('param', rowParams), async (c) => {
    const { module, id } = c.req.valid('param')
    const m = moduleOf(module)
    const parsed = SCHEMAS[module].edit.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success || !Object.keys(parsed.data).length) throw new Fail(400, 'invalid_input', 'Some values are not valid.')
    const row = await asUser(c.var.userId, (trx) =>
      loose(trx).updateTable(m.table).set(parsed.data).where('id', '=', id).returningAll().executeTakeFirst(),
    )
    // RLS hides rows you may not change: same answer as no permission.
    if (!row) throw new Fail(403, '42501', 'Not allowed.')
    return c.json(row)
  })

  .delete('/records/:module/:id', valid('param', rowParams), async (c) => {
    const { module, id } = c.req.valid('param')
    const m = moduleOf(module)
    const row = await asUser(c.var.userId, (trx) =>
      loose(trx).deleteFrom(m.table).where('id', '=', id).returning(['org_id', 'project_id', ...(m.file ? [m.file.column] : [])]).executeTakeFirst(),
    )
    if (!row) throw new Fail(403, '42501', 'Not allowed.')
    const path = m.file ? (row[m.file.column] as string | null) : null
    if (m.file && path?.startsWith(`${row.org_id}/${row.project_id}/`)) await removeStored(m.file.bucket, path)
    return c.json({ ok: true })
  })
