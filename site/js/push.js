// Notifications on this device (a friend's message or game invitation while the app is closed).
// The service worker (sw.js) shows them; the server sends them (server/src/webpush.js).
//
// On iPhone and iPad, web pages can only show notifications once they're added to the Home Screen
// and opened from there (iOS 16.4 or later).
import * as api from './api.js?v=24';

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

// Whether the owner of this device wants notifications here: set when they turn them on, and
// cleared only when they turn them off in Settings. Nothing else (logging out, switching
// accounts, the browser replacing or losing its notification address) turns them off: the app
// quietly sets them up again the next time it opens (relink).
const WANTED_KEY = 'utt-notifications';
const wanted = () => { try { return localStorage.getItem(WANTED_KEY) === 'on'; } catch { return false; } };
function setWanted(on) {
  try { if (on) localStorage.setItem(WANTED_KEY, 'on'); else localStorage.removeItem(WANTED_KEY); } catch {}
}

// This device's subscription for our server key: the existing one, or a new one (permission must
// already be granted). A subscription made for a different server key is replaced.
async function subscribe({ fresh = false } = {}) {
  const reg = await navigator.serviceWorker.ready;
  const { key } = await api.getPushKey();
  const keyBytes = fromB64url(key);
  let sub = await reg.pushManager.getSubscription();
  if (sub && sub.options?.applicationServerKey) {
    const old = new Uint8Array(sub.options.applicationServerKey);
    if (old.length !== keyBytes.length || old.some((b, i) => b !== keyBytes[i])) fresh = true;
  }
  if (sub && fresh) { await sub.unsubscribe().catch(() => {}); sub = null; }
  return sub || reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes });
}

// Tell the server (for whoever is logged in). If it knows this address has stopped working (the
// push service said so), get a new one and send that instead.
async function register(sub) {
  const answer = await api.subscribePush(sub.toJSON());
  if (answer?.renew) await api.subscribePush((await subscribe({ fresh: true })).toJSON());
}

// Ask for permission (must run straight from a tap), subscribe, and tell the server.
export async function turnOn() {
  const result = await Notification.requestPermission();
  if (result !== 'granted') {
    throw new Error(result === 'denied'
      ? "Notifications are blocked for this site. Allow them in your browser's or phone's settings, then try again."
      : "Notifications weren't allowed.");
  }
  setWanted(true);
  await register(await subscribe());
}

// Only from the switch in Settings: the owner of this device doesn't want them here any more.
export async function turnOff() {
  setWanted(false);
  const sub = await subscription();
  if (!sub) return;
  await api.unsubscribePush(sub.endpoint).catch(() => {});
  await sub.unsubscribe().catch(() => {});
}

// Each time the app opens signed in, and after logging in: link this device's notifications to
// whoever is logged in. If they were turned on here and have since gone missing (the browser
// replaced or dropped the address, or it stopped working), set them up again without asking:
// permission is already granted. Turned off in the phone's or browser's settings: left alone.
export async function relink() {
  if (permission() !== 'granted') return;
  try {
    let sub = await subscription();
    if (sub) setWanted(true); // turned on before this was remembered
    else if (wanted()) sub = await subscribe();
    if (sub) await register(sub);
  } catch {}
}
