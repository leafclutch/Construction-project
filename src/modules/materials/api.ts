import { api, query, type Tables } from '../../lib/api'
import { saveRecord } from '../../lib/outbox'

export type MaterialEntry = Tables<'material_entries'>
export type MaterialInput = Pick<MaterialEntry, 'entry_date' | 'material' | 'quantity' | 'unit' | 'supplier'>

export const MATERIALS = ['Cement', 'Sand', 'Aggregate (Gitti)', 'Steel rod', 'Bricks', 'Stone', 'Blocks', 'Timber', 'Waterproofing', 'Other']
export const UNITS = ['Bags', 'Kg', 'Ton', 'Tractor', 'Truck', 'Cft', 'm³', 'Pcs', 'Litre']

export const listMaterials = (projectId: string, material?: string) =>
  api<MaterialEntry[]>('GET', `/projects/${projectId}/records/materials${query({ material })}`)

/** Saves now (challan photo first), or on the phone to upload later when there is no signal. */
export const addMaterial = (orgId: string, projectId: string, input: MaterialInput, challan: File | null) =>
  saveRecord({
    table: 'material_entries',
    orgId,
    projectId,
    row: input,
    summary: `${input.quantity} ${input.unit} ${input.material}`,
    file: { bucket: 'receipts', column: 'challan_path', file: challan },
  })

/** Edits the text and number fields; the challan photo stays as it is. */
export const updateMaterial = (id: string, input: MaterialInput) => api('PATCH', `/records/materials/${id}`, input)

/** The server removes the challan photo too. */
export const deleteMaterial = (row: MaterialEntry) => api('DELETE', `/records/materials/${row.id}`)
