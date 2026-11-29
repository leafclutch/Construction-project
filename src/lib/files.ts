import { api } from './api'

export type Bucket = 'drawings' | 'receipts' | 'avatars'

/** Where the server serves a stored file (it checks the viewer's permission). */
export const fileUrl = (bucket: Bucket, path: string) => `/api/files/${bucket}/${path.split('/').map(encodeURIComponent).join('/')}`

export const safeFileName = (name: string) => name.normalize('NFKD').replace(/[^\w.-]+/g, '_').slice(-80) || 'file'

/** Stores the file at `path` (e.g. "<org>/<project>/<uuid>-<name>"). 409 = already stored there. */
export const putFile = (bucket: Bucket, path: string, file: Blob) => api<{ path: string }>('PUT', fileUrl(bucket, path).slice(4), file)

/** Uploads to "<org>/<project>/<uuid>-<name>" (the server checks the project permission) and returns the path. */
export async function uploadFile(bucket: Bucket, orgId: string, projectId: string, file: File): Promise<string> {
  const path = `${orgId}/${projectId}/${crypto.randomUUID()}-${safeFileName(file.name)}`
  await putFile(bucket, path, file)
  return path
}

export async function removeFile(bucket: Bucket, path: string | null) {
  if (path) await api('DELETE', fileUrl(bucket, path).slice(4))
}

/** Opens a stored file in a new tab. */
export async function openFile(bucket: Bucket, path: string) {
  window.open(fileUrl(bucket, path), '_blank', 'noopener')
}

export const MAX_RECEIPT_BYTES = 10 * 1024 * 1024
export const MAX_DRAWING_BYTES = 50 * 1024 * 1024
