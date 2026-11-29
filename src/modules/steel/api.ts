import { api, type Tables } from '../../lib/api'
import { saveRecord } from '../../lib/outbox'

export type BbsItem = Tables<'bbs_items'>
export type SteelInput = Pick<BbsItem, 'member' | 'bar_dia_mm' | 'bar_count' | 'cut_length_m'>

export const listBbs = (projectId: string) => api<BbsItem[]>('GET', `/projects/${projectId}/records/steel`)

export const updateBbs = (id: string, input: SteelInput) => api('PATCH', `/records/steel/${id}`, input)

export const deleteBbs = (id: string) => api('DELETE', `/records/steel/${id}`)

/** Saves now, or on the phone to upload later when there is no signal. */
export const addBbs = (orgId: string, projectId: string, input: SteelInput) =>
  saveRecord({ table: 'bbs_items', orgId, projectId, row: input, summary: `${input.bar_count} × ${input.bar_dia_mm} mm · ${input.member}` })
