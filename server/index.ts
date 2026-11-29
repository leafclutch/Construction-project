import { serve } from '@hono/node-server'
import { serveStatic } from '@hono/node-server/serve-static'
import { app } from './app'
import { pool } from './db/index'

// Production: this one process serves the API and the built app (same address, so the
// session cookie and file links just work). In dev, Vite serves the app and proxies /api here.
if (process.env.SERVE_APP === '1') {
  const root = process.env.APP_DIR ?? './dist'
  app.use(
    '*',
    serveStatic({
      root,
      onFound: (path, c) => {
        // Hashed files never change; the page, service worker and manifest must be re-checked.
        const immutable = path.includes('/assets/')
        c.header('Cache-Control', immutable ? 'public, max-age=31536000, immutable' : 'no-cache')
      },
    }),
  )
  // Every other non-API path is a page of the single-page app.
  app.get('*', serveStatic({ root, path: 'index.html', onFound: (_p, c) => c.header('Cache-Control', 'no-cache') }))
}

const port = Number(process.env.PORT ?? 8787)
const server = serve({ fetch: app.fetch, port, hostname: process.env.HOST ?? '127.0.0.1' }, () => console.log(`Thekka server on :${port}`))

// docker stop / restart: finish open requests, then close the database pool.
process.on('SIGTERM', () => server.close(() => void pool.end().then(() => process.exit(0))))
