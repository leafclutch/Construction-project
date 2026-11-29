import { api, type Tables } from '../../lib/api'
import { saveRecord } from '../../lib/outbox'

export type VatBill = Tables<'vat_bills'>
export type VatBillInput = Pick<VatBill, 'bill_date' | 'bill_no' | 'supplier_name' | 'supplier_pan' | 'taxable_amount' | 'vat_included'>

export const listBills = (projectId: string) => api<VatBill[]>('GET', `/projects/${projectId}/records/bills`)

/** Saves now (bill copy first), or on the phone to upload later when there is no signal. */
export const addBill = (orgId: string, projectId: string, input: VatBillInput, file: File | null) =>
  saveRecord({
    table: 'vat_bills',
    orgId,
    projectId,
    row: input,
    summary: `Bill ${input.bill_no} · ${input.supplier_name}`,
    file: { bucket: 'receipts', column: 'file_path', file },
  })

/** Edits the bill details; the bill copy stays as it is. */
export const updateBill = (id: string, input: VatBillInput) => api('PATCH', `/records/bills/${id}`, input)

/** The server removes the bill copy too. */
export const deleteBill = (row: VatBill) => api('DELETE', `/records/bills/${row.id}`)
