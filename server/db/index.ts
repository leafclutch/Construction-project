import { Kysely, PostgresDialect } from 'kysely'
import pg from 'pg'
import type { DB } from './types'

// Values come back the way the app has always used them (and server/db/types.ts says):
// money/quantities as numbers, dates as 'YYYY-MM-DD', timestamps as ISO strings.
// ponytail: numeric → JS number is exact for the ledger's 14,2 / 16,2 columns below ~10^13.
pg.types.setTypeParser(pg.types.builtins.NUMERIC, Number)
pg.types.setTypeParser(pg.types.builtins.INT8, Number)
pg.types.setTypeParser(pg.types.builtins.DATE, (v) => v)
pg.types.setTypeParser(pg.types.builtins.TIMESTAMPTZ, (v) => new Date(v).toISOString())

const url = process.env.DATABASE_URL
if (!url) throw new Error('DATABASE_URL is not set')

/** Logged in as thekka_app: RLS applies to every query. */
export const pool = new pg.Pool({ connectionString: url, max: 10 })
export const db = new Kysely<DB>({ dialect: new PostgresDialect({ pool }) })
