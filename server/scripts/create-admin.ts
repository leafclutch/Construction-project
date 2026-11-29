// Creates a login on the database in MIGRATE_DATABASE_URL (owner role). Asks for the password
// with hidden typing; it is never printed or stored, only its argon2 hash.
//   pnpm admin:create --super                     a Leafclutch super admin
//   pnpm admin:create --firm "RAR Engineering"    a firm and its owner
// Production: add --env-file=.env.production.local before the script (see docs/DEPLOY.md).
import { createInterface } from 'node:readline'
import pg from 'pg'
import { hash } from '@node-rs/argon2'

const args = process.argv.slice(2)
const firm = args.includes('--firm') ? args[args.indexOf('--firm') + 1] : null
function stop(message: string): never {
  console.error(message)
  process.exit(1)
}
if (!args.includes('--super') && !firm) stop('Use --super or --firm "Firm name".')
if (!process.env.MIGRATE_DATABASE_URL) stop('MIGRATE_DATABASE_URL is not set.')

function ask(question: string, hidden = false): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true })
  if (hidden) (rl as unknown as { _writeToOutput: (s: string) => void })._writeToOutput = (s) => s.includes(question) && process.stdout.write(s)
  return new Promise((resolve) =>
    rl.question(question, (answer) => {
      rl.close()
      if (hidden) process.stdout.write('\n')
      resolve(answer.trim())
    }),
  )
}

const email = (await ask('Email: ')).toLowerCase()
const fullName = await ask('Full name: ')
const password = await ask('Password (hidden, 8+ characters): ', true)
if (password.length < 8) stop('Password must be at least 8 characters.')
if ((await ask('Type it again: ', true)) !== password) stop('The two passwords do not match.')

const client = new pg.Client({ connectionString: process.env.MIGRATE_DATABASE_URL })
await client.connect()
try {
  await client.query('begin')
  const { rows } = await client.query<{ id: string }>('insert into public.users (email, password_hash) values ($1, $2) returning id', [email, await hash(password)])
  const id = rows[0].id
  await client.query('insert into public.profiles (id, full_name, email) values ($1, $2, $3)', [id, fullName, email])
  if (firm) {
    const org = await client.query<{ id: string }>('insert into public.organizations (name) values ($1) returning id', [firm])
    await client.query("insert into public.memberships (org_id, user_id, role) values ($1, $2, 'owner')", [org.rows[0].id, id])
  } else {
    await client.query('insert into public.platform_admins (user_id) values ($1)', [id])
  }
  await client.query('commit')
  console.log(firm ? `Created firm "${firm}" with owner ${email}.` : `Created super admin ${email}.`)
} catch (e) {
  await client.query('rollback')
  throw e
} finally {
  await client.end()
}
