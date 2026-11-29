import { sql, type Transaction } from 'kysely'
import { db } from './index'
import type { DB } from './types'

export type Trx = Transaction<DB>

/**
 * Runs `fn` in one transaction as this person: `app.user_id` is set for the transaction
 * only, so every RLS policy and app.* function sees who is asking. All data routes use this.
 */
export function asUser<T>(userId: string, fn: (trx: Trx) => Promise<T>): Promise<T> {
  return db.transaction().execute(async (trx) => {
    await sql`select set_config('app.user_id', ${userId}, true)`.execute(trx)
    return fn(trx)
  })
}
