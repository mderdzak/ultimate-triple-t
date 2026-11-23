// Notifications on this device (a friend's message or game invitation while the app is closed).
// The service worker (sw.js) shows them; the server sends them (server/src/webpush.js).
//
// On iPhone and iPad, web pages can only show notifications once they're added to the Home Screen
// and opened from there (iOS 16.4 or later).
import * as api from './api.js?v=20';

export const supported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
export const isIos = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
export const isInstalledApp = () => document.documentElement.classList.contains('is-app');
export const permission = () => (supported() ? Notification.permission : 'unsupported');

async function subscription() {
  if (!supported()) return null;
  const reg = await navigator.serviceWorker.getRegistration();
  return reg ? reg.pushManager.getSubscription() : null;
}

export async function isOn() {
  return permission() === 'granted' && Boolean(await subscription());
}

const fromB64url = (text) => {
  const s = text.replace(/-/g, '+').replace(/_/g, '/');
  return Uint8Array.from(atob(s + '='.repeat((4 - (s.length % 4)) % 4)), (c) => c.charCodeAt(0));
};

// Ask for permission (must run straight from a tap), subscribe, and tell the server.
export async function turnOn() {
  const result = await Notification.requestPermission();
  if (result !== 'granted') {
    throw new Error(result === 'denied'
      ? "Notifications are blocked for this site. Allow them in your browser's or phone's settings, then try again."
      : "Notifications weren't allowed.");
  }
  const reg = await navigator.serviceWorker.ready;
  const { key } = await api.getPushKey();
  let sub = await reg.pushManager.getSubscription();
  const keyBytes = fromB64url(key);
  // Subscribed before with a different server key: start again.
  if (sub && sub.options?.applicationServerKey) {
    const old = new Uint8Array(sub.options.applicationServerKey);
    if (old.length !== keyBytes.length || old.some((b, i) => b !== keyBytes[i])) { await sub.unsubscribe(); sub = null; }
  }
  if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes });
  await api.subscribePush(sub.toJSON());
}

// tellServer: false when logging out (the server already forgets this device with the sign-in).
export async function turnOff(tellServer = true) {
  const sub = await subscription();
  if (!sub) return;
  if (tellServer) await api.unsubscribePush(sub.endpoint).catch(() => {});
  await sub.unsubscribe().catch(() => {});
}

// After logging in: if this device already has notifications on, link them to this sign-in.
export async function relink() {
  if (permission() !== 'granted') return;
  const sub = await subscription();
  if (sub) await api.subscribePush(sub.toJSON()).catch(() => {});
}
