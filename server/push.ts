import { sql } from 'kysely'
import * as webpush from 'web-push'
import { asUser } from './db/scope'

// Tells the firm's owners/admins when site staff add a record (was the `push` Edge Function).
const publicKey = process.env.VITE_VAPID_PUBLIC_KEY
const privateKey = process.env.VAPID_PRIVATE_KEY
const enabled = Boolean(publicKey && privateKey)
if (enabled) webpush.setVapidDetails(process.env.VAPID_SUBJECT ?? 'mailto:support@thekka.app', publicKey!, privateKey!)

export type PushTable = 'labour_entries' | 'material_entries' | 'vat_bills' | 'bbs_items'
type Row = Record<string, unknown> & { project_id: string }

const npr = (n: number) => `Rs. ${new Intl.NumberFormat('en-IN', { maximumFractionDigits: 2 }).format(n)}`

// What each table says, and which page it opens.
const MESSAGES: Record<PushTable, { section: string; title: string; body: (r: Row) => string }> = {
  labour_entries: { section: 'labour', title: 'Labour added', body: (r) => `${r.worker_count} × ${r.category}` },
  material_entries: { section: 'materials', title: 'Material received', body: (r) => `${Number(r.quantity)} ${r.unit} ${r.material}` },
  vat_bills: { section: 'bills', title: 'VAT bill added', body: (r) => `${r.supplier_name} · ${npr(Number(r.gross_amount))}` },
  bbs_items: { section: 'steel', title: 'Steel added', body: (r) => `${r.bar_count} × ${r.bar_dia_mm} mm bars · ${r.member}` },
}

type Job = { sub_id: string; endpoint: string; p256dh: string; auth: string; project_name: string; author_name: string; row_data: Row }

/** Who to tell about this new row (empty unless site staff added it). */
export const pushJob = (userId: string, table: PushTable, id: string) =>
  asUser(userId, async (trx) => (await sql<Job>`select * from app.push_job(${table}, ${id})`.execute(trx)).rows)

/** After the insert committed. Never throws: a failed notification must not fail the save. */
export async function notifyAdded(userId: string, table: PushTable, id: string): Promise<number> {
  if (!enabled) return 0
  try {
    const jobs = await pushJob(userId, table, id)
    const gone: string[] = []
    let sent = 0
    await Promise.all(
      jobs.map(async (j) => {
        const message = MESSAGES[table]
        const payload = JSON.stringify({
          title: `${message.title} · ${j.project_name}`,
          body: `${j.author_name}: ${message.body(j.row_data)}`,
          url: `/p/${j.row_data.project_id}/${message.section}`,
          tag: `${table}:${j.row_data.project_id}`,
        })
        try {
          await webpush.sendNotification({ endpoint: j.endpoint, keys: { p256dh: j.p256dh, auth: j.auth } }, payload, { TTL: 60 * 60 * 24 })
          sent++
        } catch (e) {
          // 404/410: the browser dropped this subscription.
          const status = (e as { statusCode?: number }).statusCode
          if (status === 404 || status === 410) gone.push(j.sub_id)
          else console.error('push failed', status)
        }
      }),
    )
    if (gone.length) await asUser(userId, (trx) => sql`select app.push_forget(${gone}::uuid[])`.execute(trx))
    return sent
  } catch (e) {
    console.error('push failed', e)
    return 0
  }
}
