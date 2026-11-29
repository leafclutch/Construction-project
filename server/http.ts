import { zValidator } from '@hono/zod-validator'
import type { Context } from 'hono'
import { HTTPException } from 'hono/http-exception'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import type { ZodType } from 'zod'

/** An error the person should see: HTTP status + the code src/lib/errors.ts understands. */
export class Fail extends Error {
  constructor(
    public status: ContentfulStatusCode,
    public code: string,
    message: string,
  ) {
    super(message)
  }
}

type PgError = { code?: string; message: string; where?: string; constraint?: string }

/**
 * Postgres errors keep their codes, so the app's messages stay the same. Errors raised by
 * our own functions (PL/pgSQL `raise`) carry a sentence meant for people; pass it on.
 */
export function errorBody(err: unknown): { status: ContentfulStatusCode; code: string; message: string } {
  if (err instanceof Fail) return { status: err.status, code: err.code, message: err.message }
  // Hono's own refusals (e.g. the validator on a body that isn't JSON).
  if (err instanceof HTTPException && err.status < 500) return { status: err.status as ContentfulStatusCode, code: 'invalid_input', message: 'Check the form.' }
  const e = err as PgError
  const ours = Boolean(e?.where?.includes('PL/pgSQL'))
  switch (e?.code) {
    case '42501':
      return ours ? { status: 403, code: 'forbidden', message: e.message } : { status: 403, code: '42501', message: 'Not allowed.' }
    case '23505':
      return e.constraint === 'users_email_key'
        ? { status: 409, code: 'email_exists', message: 'This email already has an account.' }
        : { status: 409, code: '23505', message: 'Already exists.' }
    case '22023':
      return { status: 400, code: 'invalid_input', message: e.message }
    case 'P0002':
      return { status: 404, code: 'P0002', message: e.message }
    case '23503':
    case '23514':
    case '22P02':
    case '22003':
    case '22007':
    case '22008':
      return { status: 400, code: e.code, message: 'Some values are not valid.' }
  }
  console.error(err)
  return { status: 500, code: 'server_error', message: 'Something went wrong.' }
}

export function sendError(c: Context, err: unknown) {
  const { status, code, message } = errorBody(err)
  return c.json({ code, message }, status)
}

/** zod validation with our error shape: 400 invalid_input + the first problem. */
export const valid = <T extends ZodType, Target extends 'json' | 'query' | 'param'>(target: Target, schema: T) =>
  zValidator(target, schema, (result, c) => {
    if (!result.success) {
      const issue = result.error.issues[0]
      // A schema can name the app's error code as its message, e.g. z.string().min(8, 'weak_password').
      if (issue && /^[a-z_]+$/.test(issue.message)) return c.json({ code: issue.message, message: issue.message }, 400)
      const field = issue?.path.join('.')
      return c.json({ code: 'invalid_input', message: field ? `Check ${field.replace(/_/g, ' ')}.` : 'Check the form.' }, 400)
    }
  })
