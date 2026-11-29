import { createReadStream } from 'node:fs'
import { mkdir, open, rename, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { sql } from 'kysely'
import type { Env } from './auth'
import { asUser, type Trx } from './db/scope'
import { Fail } from './http'

// Uploaded files on the VPS disk: FILES_DIR/<bucket>/<path>.
//   drawings, receipts: <org_id>/<project_id>/<name>, checked with private.can (same rules as
//   the old storage policies); avatars: <user_id>/<name>, each person only their own folder.
const root = resolve(process.env.FILES_DIR ?? './.data/files')

export type Bucket = 'drawings' | 'receipts' | 'avatars'
type Action = 'view' | 'add' | 'delete'

const BUCKETS: Record<Bucket, { maxBytes: number; types: string[]; perms?: Record<Action, string[]> }> = {
  drawings: {
    maxBytes: 50 * 1024 * 1024,
    types: ['application/pdf', 'image/png', 'image/jpeg', 'image/webp'],
    perms: { view: ['drawings.view'], add: ['drawings.add'], delete: ['drawings.delete'] },
  },
  receipts: {
    maxBytes: 10 * 1024 * 1024,
    types: ['application/pdf', 'image/png', 'image/jpeg', 'image/webp', 'image/heic'],
    perms: { view: ['materials.view', 'bills.view'], add: ['materials.add', 'bills.add'], delete: ['materials.delete', 'bills.delete'] },
  },
  avatars: { maxBytes: 2 * 1024 * 1024, types: ['image/jpeg', 'image/png', 'image/webp'] },
}

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
const NAME = '[\\w.-]{1,120}'
const PROJECT_PATH = new RegExp(`^(${UUID})/(${UUID})/${NAME}$`)
const AVATAR_PATH = new RegExp(`^(${UUID})/${NAME}$`)

/** What a file really is, from its first bytes (the name and the browser's word don't count). */
export function sniff(b: Uint8Array): string | null {
  const ascii = (from: number, to: number) => String.fromCharCode(...b.subarray(from, to))
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg'
  if (ascii(0, 8) === '\x89PNG\r\n\x1a\n') return 'image/png'
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp'
  if (ascii(0, 5) === '%PDF-') return 'application/pdf'
  if (ascii(4, 8) === 'ftyp' && ['heic', 'heix', 'mif1', 'msf1'].includes(ascii(8, 12))) return 'image/heic'
  return null
}

function parse(bucket: string, path: string) {
  if (!Object.hasOwn(BUCKETS, bucket)) throw new Fail(404, 'not_found', 'Not found.')
  const m = (bucket === 'avatars' ? AVATAR_PATH : PROJECT_PATH).exec(path)
  if (!m || path.includes('..')) throw new Fail(400, 'invalid_input', 'Check the file name.')
  return { bucket: bucket as Bucket, path, owner: m[1], project: m[2] as string | undefined }
}

async function allowed(trx: Trx, userId: string, f: ReturnType<typeof parse>, action: Action) {
  if (f.bucket === 'avatars') return f.owner === userId
  const perms = BUCKETS[f.bucket].perms![action]
  const { rows } = await sql<{ ok: boolean }>`
    select (${sql.join(perms.map((p) => sql`private.can(${f.owner}, ${f.project}, ${p})`), sql` or `)}
      ${action === 'view' ? sql`or private.is_platform_admin()` : sql``}) as ok`.execute(trx)
  return rows[0].ok
}

const diskPath = (bucket: Bucket, path: string) => join(root, bucket, path)

/** Removes a file the caller already proved they may remove (a record they deleted). */
export async function removeStored(bucket: Bucket, path: string | null | undefined) {
  if (path) await unlink(diskPath(bucket, path)).catch(() => {})
}

/** Everything uploaded for a project (it was just deleted). */
export async function removeProjectFiles(orgId: string, projectId: string) {
  for (const bucket of ['drawings', 'receipts'] as const) await rm(join(root, bucket, orgId, projectId), { recursive: true, force: true })
}

export const files = new Hono<Env>()
  .put('/:bucket/*', bodyLimit({ maxSize: 50 * 1024 * 1024, onError: () => { throw new Fail(413, 'file_too_large', 'This file is too large.') } }), async (c) => {
    const f = parse(c.req.param('bucket'), c.req.path.split(`/files/${c.req.param('bucket')}/`)[1] ?? '')
    if (!(await asUser(c.var.userId, (trx) => allowed(trx, c.var.userId, f, 'add')))) throw new Fail(403, '42501', 'Not allowed.')
    const body = new Uint8Array(await c.req.arrayBuffer())
    const rules = BUCKETS[f.bucket]
    if (body.length === 0) throw new Fail(400, 'invalid_input', 'The file is empty.')
    if (body.length > rules.maxBytes) throw new Fail(413, 'file_too_large', 'This file is too large.')
    if (!rules.types.includes(sniff(body) ?? '')) throw new Fail(415, 'file_type', 'This file type is not allowed.')

    const target = diskPath(f.bucket, f.path)
    // An offline retry may send the same file again: keep the first one.
    if (await stat(target).then(() => true, () => false)) throw new Fail(409, 'file_exists', 'Already uploaded.')
    await mkdir(join(target, '..'), { recursive: true })
    const temp = `${target}.${randomUUID()}.part`
    await writeFile(temp, body, { flag: 'wx' })
    await rename(temp, target)
    return c.json({ path: f.path }, 201)
  })

  .get('/:bucket/*', async (c) => {
    const f = parse(c.req.param('bucket'), c.req.path.split(`/files/${c.req.param('bucket')}/`)[1] ?? '')
    if (!(await asUser(c.var.userId, (trx) => allowed(trx, c.var.userId, f, 'view')))) throw new Fail(404, 'not_found', 'Not found.')
    const target = diskPath(f.bucket, f.path)
    const info = await stat(target).catch(() => null)
    if (!info?.isFile()) throw new Fail(404, 'not_found', 'Not found.')
    const head = new Uint8Array(16)
    const fh = await open(target)
    await fh.read(head, 0, 16, 0).finally(() => fh.close())
    c.header('Content-Type', sniff(head) ?? 'application/octet-stream')
    c.header('Content-Length', String(info.size))
    c.header('Content-Disposition', 'inline')
    c.header('Cache-Control', 'private, max-age=3600')
    return c.body(Readable.toWeb(createReadStream(target)) as ReadableStream)
  })

  .delete('/:bucket/*', async (c) => {
    const f = parse(c.req.param('bucket'), c.req.path.split(`/files/${c.req.param('bucket')}/`)[1] ?? '')
    if (!(await asUser(c.var.userId, (trx) => allowed(trx, c.var.userId, f, 'delete')))) throw new Fail(403, '42501', 'Not allowed.')
    await removeStored(f.bucket, f.path)
    return c.json({ ok: true })
  })
