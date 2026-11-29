import { api } from './api'
import type { Permission } from './permissions'

// Logins are created and reset by the server (temporary password, must be changed on first
// login). The database checks who is asking.

export type Credentials = { email: string; password: string }

export const createFirm = (input: { firm_name: string; owner_name: string; owner_email: string }) =>
  api<Credentials & { org_id: string }>('POST', '/platform/firms', input)

export const setFirmStatus = (orgId: string, status: 'active' | 'suspended') => api('PATCH', `/platform/firms/${orgId}`, { status })

export const createStaff = (input: {
  org_id: string
  full_name: string
  email: string
  role: 'site_staff' | 'admin'
  project_id?: string
  permissions?: Permission[]
}) => {
  const { org_id, ...body } = input
  return api<Credentials & { user_id: string }>('POST', `/orgs/${org_id}/staff`, body)
}

export const resetPassword = (orgId: string, userId: string) => api<Credentials>('POST', `/orgs/${orgId}/staff/${userId}/reset-password`)
