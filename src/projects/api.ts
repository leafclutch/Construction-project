import { api, type Tables } from '../lib/api'

export type Finance = Pick<Tables<'project_finance'>, 'contract_amount' | 'billed_amount'>
/** finance is null when the person may not see money; permissions are this person's toggles (empty for admins). */
export type Project = Tables<'projects'> & { finance: Finance | null; permissions: string[] }
export type ProjectSummary = Tables<'project_summaries'>
export type ProjectInput = Pick<Project, 'name' | 'code' | 'location' | 'client_name' | 'status' | 'start_date'>

export const listProjects = (orgId: string) => api<Project[]>('GET', `/orgs/${orgId}/projects`)

export const getProjectSummary = (id: string) => api<ProjectSummary>('GET', `/projects/${id}/summary`)

export const updateFinance = (projectId: string, input: Partial<Finance>) => api('PATCH', `/projects/${projectId}/finance`, input)

/** The contract amount is saved with the project, in one go. */
export const createProject = (orgId: string, input: ProjectInput, contractAmount: number) =>
  api<Tables<'projects'>>('POST', `/orgs/${orgId}/projects`, { ...input, contract_amount: contractAmount })

export const updateProject = (id: string, input: ProjectInput) => api('PATCH', `/projects/${id}`, input)

/** Rows cascade in the database; the server deletes the project's files. */
export const deleteProject = (project: Project) => api('DELETE', `/projects/${project.id}`)
