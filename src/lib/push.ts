// Phone notifications for owners/admins (the server sends them when site staff add records).
import { api } from './api'

const publicKey = import.meta.env.VITE_VAPID_PUBLIC_KEY as string | undefined

export const pushSupported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window && Boolean(publicKey)

function keyBytes(base64url: string) {
  const raw = atob(base64url.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (base64url.length % 4)) % 4))
  return Uint8Array.from(raw, (c) => c.charCodeAt(0))
}

/** This phone's subscription, if notifications are on here. */
export async function currentSubscription() {
  if (!pushSupported()) return null
  const reg = await navigator.serviceWorker.getRegistration()
  return (await reg?.pushManager.getSubscription()) ?? null
}

export async function enablePush() {
  if ((await Notification.requestPermission()) !== 'granted') throw { code: 'push_denied' }
  const reg = await navigator.serviceWorker.getRegistration()
  if (!reg) throw { code: 'push_unavailable' }
  let sub = await reg.pushManager.getSubscription()
  try {
    sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(publicKey!) })
  } catch {
    // The browser's push service is off or unreachable (e.g. Brave by default).
    throw { code: 'push_service' }
  }
  await save(sub)
}

function save(sub: PushSubscription) {
  const { keys } = sub.toJSON()
  return api('POST', '/push/subscription', { endpoint: sub.endpoint, p256dh: keys!.p256dh!, auth: keys!.auth! })
}

/** On app open: make sure the server still has this phone's subscription (it may have been
 * removed, or saved for someone else who used this phone). Safe to repeat. */
export async function syncPush() {
  const sub = await currentSubscription().catch(() => null)
  if (sub) await save(sub).catch(() => undefined)
}

/** Also runs on log out, so the next person on a shared phone never gets these. */
export async function disablePush() {
  const sub = await currentSubscription()
  if (!sub) return
  await api('DELETE', '/push/subscription', { endpoint: sub.endpoint })
  await sub.unsubscribe()
}
