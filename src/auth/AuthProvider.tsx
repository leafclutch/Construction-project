import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react'
import { api, type ApiError, type MemberRole, type OrgStatus } from '../lib/api'
import { isNetworkError } from '../lib/errors'
import { clearCache, setCacheUser } from '../lib/offlineCache'
import { clearOutbox, setOutboxUser } from '../lib/outbox'
import { disablePush, syncPush } from '../lib/push'

export type Membership = {
  orgId: string
  orgName: string
  role: MemberRole
  /** false: the firm turned this person's access off */
  active: boolean
  orgStatus: OrgStatus
  /** Thekka support looking at a firm: can see everything, change nothing */
  readOnly?: boolean
}

/** GET /api/auth/me */
type Me = {
  userId: string
  email: string | null
  fullName: string | null
  /** Served by the API (it checks it's yours), or null for initials. */
  avatarUrl: string | null
  mustChangePassword: boolean
  platformAdmin: boolean
  memberships: Membership[]
}

type Session = { user: { id: string; email: string } }

type AuthState = {
  session: Session | null
  /** undefined while loading */
  memberships: Membership[] | undefined
  membership: Membership | null
  loadError: unknown
  ready: boolean
  isAdmin: boolean
  /** Leafclutch super admin */
  platformAdmin: boolean
  mustChangePassword: boolean
  /** From profiles; null until set */
  fullName: string | null
  avatarUrl: string | null
  selectOrg: (orgId: string) => void
  /** Super admin only: open a firm read-only, or null to leave it */
  viewOrg: (org: { id: string; name: string } | null) => void
  refresh: () => Promise<void>
  signIn: (email: string, password: string, platform?: boolean) => Promise<void>
  signOut: () => Promise<void>
}

const AuthContext = createContext<AuthState | null>(null)
const ORG_KEY = 'ns.org'
const VIEW_KEY = 'ns.view'
const authKey = (userId: string) => `ns.auth.${userId}`
// The last person signed in on this phone, so the app opens without signal.
const LAST_KEY = 'ns.me'
// Logged out without signal: the login cookie is ended with the server at the next chance.
const LOGOUT_KEY = 'ns.logout'

function readView(): { id: string; name: string } | null {
  try {
    return JSON.parse(localStorage.getItem(VIEW_KEY) ?? 'null')
  } catch {
    return null
  }
}

export function AuthProvider({ children }: { children: ReactNode }) {
  // undefined while loading, null when signed out
  const [me, setMe] = useState<Me | null | undefined>(undefined)
  const [loadError, setLoadError] = useState<unknown>(null)
  const [orgId, setOrgId] = useState(() => localStorage.getItem(ORG_KEY))
  const [viewing, setViewing] = useState(readView)

  const refresh = useCallback(async () => {
    try {
      if (localStorage.getItem(LOGOUT_KEY)) {
        await api('POST', '/auth/logout')
        localStorage.removeItem(LOGOUT_KEY)
      }
      const next = await api<Me>('GET', '/auth/me')
      localStorage.setItem(LAST_KEY, next.userId)
      localStorage.setItem(authKey(next.userId), JSON.stringify(next))
      setLoadError(null)
      setMe(next)
      if (!next.mustChangePassword) void syncPush()
    } catch (e) {
      if ((e as ApiError).status === 401) {
        setLoadError(null)
        return setMe(null)
      }
      // No signal: open with what this person had last time (their firm, role, name).
      const last = localStorage.getItem(LAST_KEY)
      const saved = last && !localStorage.getItem(LOGOUT_KEY) ? localStorage.getItem(authKey(last)) : null
      if (isNetworkError(e) && saved) {
        setLoadError(null)
        return setMe(JSON.parse(saved))
      }
      setLoadError(e)
    }
  }, [])

  useEffect(() => {
    // State is set after the fetch resolves, not synchronously.
    // eslint-disable-next-line react/set-state-in-effect
    void refresh()
    // A request was refused with 401 (logged out elsewhere, password reset): check again.
    const recheck = () => void refresh()
    window.addEventListener('app:signed-out', recheck)
    return () => window.removeEventListener('app:signed-out', recheck)
  }, [refresh])

  const userId = me?.userId

  // Offline data and the outbox belong to whoever is signed in.
  useEffect(() => {
    setCacheUser(userId ?? null)
    setOutboxUser(userId ?? null)
  }, [userId])

  const memberships = me === undefined ? undefined : (me?.memberships ?? [])
  const platformAdmin = me?.platformAdmin ?? false

  const membership: Membership | null =
    platformAdmin && viewing
      ? { orgId: viewing.id, orgName: viewing.name, role: 'site_staff', active: true, orgStatus: 'active', readOnly: true }
      : memberships?.length
        ? (memberships.find((m) => m.orgId === orgId) ?? memberships[0])
        : null

  const selectOrg = useCallback((id: string) => {
    localStorage.setItem(ORG_KEY, id)
    setOrgId(id)
  }, [])

  const viewOrg = useCallback((org: { id: string; name: string } | null) => {
    if (org) localStorage.setItem(VIEW_KEY, JSON.stringify(org))
    else localStorage.removeItem(VIEW_KEY)
    setViewing(org)
  }, [])

  const signIn = useCallback(
    async (email: string, password: string, platform = false) => {
      await api('POST', '/auth/login', { email, password, platform })
      localStorage.removeItem(LOGOUT_KEY)
      await refresh()
    },
    [refresh],
  )

  const signOut = useCallback(async () => {
    if (userId) localStorage.removeItem(authKey(userId))
    localStorage.removeItem(LAST_KEY)
    await disablePush().catch(() => undefined)
    await clearOutbox()
    await clearCache()
    await api('POST', '/auth/logout').catch((e) => {
      if (isNetworkError(e)) localStorage.setItem(LOGOUT_KEY, '1')
    })
    for (const key of [ORG_KEY, VIEW_KEY]) localStorage.removeItem(key)
    setOrgId(null)
    setViewing(null)
    setMe(null)
  }, [userId])

  const session: Session | null = me ? { user: { id: me.userId, email: me.email ?? '' } } : null

  const value: AuthState = {
    session,
    memberships,
    membership,
    loadError,
    ready: me !== undefined || Boolean(loadError),
    isAdmin: Boolean(membership && !membership.readOnly && membership.active && membership.orgStatus === 'active' && membership.role !== 'site_staff'),
    platformAdmin,
    mustChangePassword: me?.mustChangePassword ?? false,
    fullName: me?.fullName ?? null,
    avatarUrl: me?.avatarUrl ?? null,
    selectOrg,
    viewOrg,
    refresh,
    signIn,
    signOut,
  }

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}

// eslint-disable-next-line react-refresh/only-export-components
export function useAuth() {
  const ctx = useContext(AuthContext)
  if (!ctx) throw new Error('useAuth must be used inside AuthProvider')
  return ctx
}
