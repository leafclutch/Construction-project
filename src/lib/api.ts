import type { Selectable } from 'kysely'
import type { DB } from '../../server/db/types'

// The Thekka server (server/). Same address as the app, so the session cookie goes along
// by itself. Errors are thrown as { status, code, message } for src/lib/errors.ts; no
// signal stays a TypeError ("Failed to fetch") so isNetworkError and the outbox see it.

/** A row as the server returns it (types generated from the database: pnpm db:types). */
export type Tables<T extends keyof DB> = Selectable<DB[T]>
export type { DrawingCategory, MemberRole, OrgStatus, ProjectStatus } from '../../server/db/types'

export type ApiError = { status: number; code: string; message?: string }

export async function api<T = unknown>(method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', path: string, body?: unknown): Promise<T> {
  const raw = body instanceof Blob
  const res = await fetch(`/api${path}`, {
    method,
    credentials: 'same-origin',
    headers: { 'X-Thekka': '1', ...(body !== undefined && !raw ? { 'Content-Type': 'application/json' } : {}) },
    body: body === undefined ? undefined : raw ? body : JSON.stringify(body),
  })
  const data = await res.json().catch(() => null)
  if (!res.ok) {
    // The session ended (logged out elsewhere, password reset): AuthProvider shows the login.
    if (res.status === 401 && !path.startsWith('/auth/')) window.dispatchEvent(new Event('app:signed-out'))
    throw { status: res.status, code: data?.code ?? 'server_error', message: data?.message } satisfies ApiError
  }
  return data as T
}

/** `?a=1&b=2` from the filled-in values only. */
export function query(params: Record<string, string | undefined>) {
  const q = new URLSearchParams(Object.entries(params).filter((e): e is [string, string] => Boolean(e[1]))).toString()
  return q ? `?${q}` : ''
}
