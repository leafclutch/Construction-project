// Applies db/migrations/*.sql in name order, each once, each in its own transaction.
// Runs as the schema owner (MIGRATE_DATABASE_URL), never as the app role.
//   pnpm db:migrate            dev (.env.local)
//   pnpm db:migrate --list     show what would run, change nothing
import { readdir, readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import pg from 'pg'

const url = process.env.MIGRATE_DATABASE_URL
if (!url) throw new Error('MIGRATE_DATABASE_URL is not set')
const listOnly = process.argv.includes('--list')
// From the project root (dev) or the app folder (the Docker image copies db/migrations there).
const dir = resolve(process.env.MIGRATIONS_DIR ?? 'db/migrations')

const client = new pg.Client({ connectionString: url })
await client.connect()
try {
  await client.query('create table if not exists public.schema_migrations (name text primary key, applied_at timestamptz not null default now())')
  const done = new Set((await client.query<{ name: string }>('select name from public.schema_migrations')).rows.map((r) => r.name))
  const pending = (await readdir(dir)).filter((f) => f.endsWith('.sql') && !done.has(f)).sort()
  if (!pending.length) console.log('Up to date.')
  for (const name of pending) {
    if (listOnly) {
      console.log(`would apply ${name}`)
      continue
    }
    await client.query('begin')
    try {
      await client.query(await readFile(resolve(dir, name), 'utf8'))
      await client.query('insert into public.schema_migrations (name) values ($1)', [name])
      await client.query('commit')
      console.log(`applied ${name}`)
    } catch (e) {
      await client.query('rollback')
      console.error(`failed ${name}`)
      throw e
    }
  }
} finally {
  await client.end()
}
