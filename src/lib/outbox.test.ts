import { beforeEach, describe, expect, it, vi } from 'vitest'

// In-memory stand-ins for IndexedDB and the server.
const store = new Map<string, Record<string, unknown>>()
vi.mock('./idb', () => ({
  idb: {
    all: async () => [...store.values()],
    get: async (_s: string, k: string) => store.get(k),
    put: async (_s: string, v: Record<string, unknown>) => void store.set(v.id as string, v),
    del: async (_s: string, k: string) => void store.delete(k),
  },
}))

const server = {
  insert: vi.fn<(path: string, row: Record<string, unknown>) => Promise<unknown>>(),
  upload: vi.fn<(path: string) => Promise<unknown>>(),
  remove: vi.fn<(path: string) => Promise<unknown>>(),
}
vi.mock('./api', () => ({
  api: (method: string, path: string, body: unknown) =>
    method === 'POST' ? server.insert(path, body as Record<string, unknown>) : method === 'PUT' ? server.upload(path) : server.remove(path),
}))

const { saveRecord, setOutboxUser, sync, listOutbox } = await import('./outbox')

const offline = new TypeError('Failed to fetch')
const input = { table: 'labour_entries' as const, orgId: 'org', projectId: 'p1', row: { worker_count: 6 }, summary: '6 × Helper' }
const withPhoto = { ...input, table: 'vat_bills' as const, file: { bucket: 'receipts' as const, column: 'file_path', file: new Blob(['x']), name: 'bill.jpg' } }

beforeEach(() => {
  store.clear()
  vi.resetAllMocks()
  vi.stubGlobal('navigator', { onLine: true })
  vi.stubGlobal('window', new EventTarget())
  server.upload.mockResolvedValue({})
  server.remove.mockResolvedValue({})
  setOutboxUser('u1')
})

describe('outbox', () => {
  it('saves straight away with its own id when there is signal', async () => {
    server.insert.mockResolvedValue({})
    expect(await saveRecord(input)).toEqual({ queued: false })
    expect(server.insert).toHaveBeenCalledWith('/projects/p1/records/labour', { worker_count: 6, id: expect.any(String) })
    expect(store.size).toBe(0)
  })

  it('keeps the entry on the phone when the connection drops, and refusals still throw', async () => {
    server.insert.mockRejectedValue(offline)
    expect(await saveRecord(input)).toEqual({ queued: true })
    expect(await listOutbox()).toHaveLength(1)

    server.insert.mockRejectedValue({ status: 403, code: '42501' })
    await expect(saveRecord(input)).rejects.toEqual({ status: 403, code: '42501' })
    expect(store.size).toBe(1)
  })

  it('a retry sends the same id and the same photo path; a photo already stored (409) is fine', async () => {
    server.insert.mockRejectedValueOnce(offline)
    await saveRecord(withPhoto)
    const [first] = server.insert.mock.calls
    server.upload.mockRejectedValue({ status: 409, code: 'file_exists' })
    server.insert.mockResolvedValue({})
    await sync()
    expect(store.size).toBe(0)
    expect(server.insert.mock.calls[1]).toEqual(first)
    expect(first[1].file_path).toBe(`org/p1/${first[1].id}-bill.jpg`)
    expect(server.remove).not.toHaveBeenCalled()
  })

  it('a clash with another row (same bill number) is shown, and the photo sent with it removed', async () => {
    server.insert.mockRejectedValueOnce(offline)
    await saveRecord(withPhoto)
    server.insert.mockRejectedValue({ status: 409, code: '23505' })
    await sync()
    expect((await listOutbox())[0].error).toBe('This entry already exists.')
    expect(server.remove).toHaveBeenCalledWith(expect.stringMatching(/^\/files\/receipts\/org\/p1\//))
  })

  it('stops at a network failure and keeps the rest in order; refusals are marked and skipped', async () => {
    server.insert.mockRejectedValue(offline)
    await saveRecord({ ...input, summary: 'first' })
    await saveRecord({ ...input, summary: 'second' })

    await sync()
    expect((await listOutbox()).map((i) => [i.summary, i.error])).toEqual([
      ['first', undefined],
      ['second', undefined],
    ])

    server.insert.mockRejectedValueOnce({ status: 403, code: '42501' }).mockResolvedValueOnce({})
    await sync()
    const left = await listOutbox()
    expect(left).toHaveLength(1)
    expect(left[0].summary).toBe('first')
    expect(left[0].error).toMatch(/permission/)
  })

  it('only shows and sends the signed-in person’s entries', async () => {
    server.insert.mockRejectedValue(offline)
    await saveRecord(input)
    setOutboxUser('u2')
    expect(await listOutbox()).toEqual([])
  })
})
