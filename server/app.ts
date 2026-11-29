import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { secureHeaders } from 'hono/secure-headers'
import { accounts } from './accounts'
import { auth, ownPasswordSet, requireUser } from './auth'
import { files } from './files'
import { projects } from './projects'
import { records } from './records'
import { Fail, sendError } from './http'

const jsonLimit = bodyLimit({ maxSize: 1024 * 1024, onError: () => { throw new Fail(413, 'file_too_large', 'Too large.') } })

const api = new Hono()
  // CSRF: browsers only send this header from our own pages (a cross-site page would need
  // a CORS preflight, which we never answer). Plus SameSite=Lax on the session cookie.
  .use(async (c, next) => {
    if (!['GET', 'HEAD'].includes(c.req.method) && c.req.header('x-thekka') !== '1') throw new Fail(403, 'forbidden', 'Refused.')
    await next()
  })
  .get('/health', (c) => c.json({ ok: true }))
  .use('/auth/*', jsonLimit)
  .route('/auth', auth)
  // Everything below needs a signed-in person who has set their own password.
  .use(requireUser, ownPasswordSet)
  .route('/files', files) // its own size limit per bucket
  .use(jsonLimit)
  .route('/', records)
  .route('/', projects)
  .route('/', accounts)

export const app = new Hono()
  .use(
    secureHeaders({
      contentSecurityPolicy: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:', 'blob:'],
        connectSrc: ["'self'"],
        workerSrc: ["'self'"],
        manifestSrc: ["'self'"],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
        frameAncestors: ["'none'"],
      },
      crossOriginEmbedderPolicy: false,
    }),
  )
  .route('/api', api)
  .notFound((c) => (c.req.path.startsWith('/api/') ? c.json({ code: 'not_found', message: 'Not found.' }, 404) : c.text('Not found', 404)))
  .onError((err, c) => sendError(c, err))

export type AppType = typeof app
