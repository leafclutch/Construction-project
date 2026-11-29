import { api, query, type Tables } from '../../lib/api'
import { saveRecord } from '../../lib/outbox'

export type LabourEntry = Tables<'labour_entries'>
export type LabourInput = Pick<LabourEntry, 'entry_date' | 'category' | 'worker_count' | 'daily_rate' | 'remarks'>

export const LABOUR_CATEGORIES = [
  'Mason (Mistri)',
  'Helper (Labour)',
  'Carpenter',
  'Steel fixer',
  'Plumber',
  'Electrician',
  'Painter',
  'Welder',
  'Machine operator',
  'Other',
]

export const listLabour = (projectId: string, filter: { date?: string; category?: string }) =>
  api<LabourEntry[]>('GET', `/projects/${projectId}/records/labour${query({ entry_date: filter.date, category: filter.category })}`)

/** Saves now, or on the phone to upload later when there is no signal. */
export const addLabour = (orgId: string, projectId: string, input: LabourInput) =>
  saveRecord({ table: 'labour_entries', orgId, projectId, row: input, summary: `${input.worker_count} × ${input.category}` })

export const updateLabour = (id: string, input: LabourInput) => api('PATCH', `/records/labour/${id}`, input)

export const deleteLabour = (id: string) => api('DELETE', `/records/labour/${id}`)
