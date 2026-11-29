import { api, type MemberRole } from '../lib/api'
import type { Permission } from '../lib/permissions'

type Person = { full_name: string; email: string | null } | null

export type StaffMember = { user_id: string; role: MemberRole; active: boolean; created_at: string; profiles: Person }
export type TeamMember = { user_id: string; permissions: string[]; memberships: { active: boolean; profiles: Person } | null }

export const listStaff = (orgId: string) => api<StaffMember[]>('GET', `/orgs/${orgId}/staff`)

export const listAssignments = (orgId: string) => api<{ user_id: string; project_id: string }[]>('GET', `/orgs/${orgId}/assignments`)

export const listProjectTeam = (projectId: string) => api<TeamMember[]>('GET', `/projects/${projectId}/team`)

export const setActive = (orgId: string, userId: string, active: boolean) => api('PATCH', `/orgs/${orgId}/staff/${userId}`, { active })

export const setRole = (orgId: string, userId: string, role: MemberRole) => api('PATCH', `/orgs/${orgId}/staff/${userId}`, { role })

export const addToProject = (project: { id: string }, userId: string, permissions: Permission[]) =>
  api('POST', `/projects/${project.id}/team`, { user_id: userId, permissions })

export const setPermissions = (projectId: string, userId: string, permissions: Permission[]) =>
  api('PATCH', `/projects/${projectId}/team/${userId}`, { permissions })

export const removeFromProject = (projectId: string, userId: string) => api('DELETE', `/projects/${projectId}/team/${userId}`)
