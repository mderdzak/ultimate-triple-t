// Web Push: sending a notification to a phone or computer that asked for them, using only the
// built-in WebCrypto (no libraries).
//
//   - The server's identity is a P-256 key pair (VAPID, RFC 8292). It's made once inside the
//     Accounts object and never leaves it; only the public half is given to pages.
//   - Each notification is encrypted for that one device (RFC 8291, aes128gcm): the push service
//     that delivers it (Apple, Google, Mozilla, Microsoft) can't read what it says.
//   - Pushes only go to the push services' own addresses (PUSH_HOSTS), never anywhere else.

const enc = new TextEncoder();

export function b64url(bytes) {
  let s = '';
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromB64url(text) {
  const s = String(text).replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(s + '='.repeat((4 - (s.length % 4)) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

const concat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let i = 0;
  for (const p of parts) { out.set(p, i); i += p.length; }
  return out;
};

// Where a subscription may point: the browsers' push services, over HTTPS.
const PUSH_HOSTS = [/(^|\.)push\.apple\.com$/, /^fcm\.googleapis\.com$/, /(^|\.)push\.services\.mozilla\.com$/, /(^|\.)notify\.windows\.com$/];

// A subscription from a page -> { endpoint, p256dh, auth } (checked), or null.
export function cleanSubscription(sub) {
  if (!sub || typeof sub !== 'object') return null;
  const endpoint = typeof sub.endpoint === 'string' ? sub.endpoint : '';
  if (endpoint.length > 1000) return null;
  let url;
  try { url = new URL(endpoint); } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
  if (!PUSH_HOSTS.some((re) => re.test(url.hostname))) return null;
  const keys = sub.keys || {};
  try {
    if (fromB64url(keys.p256dh).length !== 65 || fromB64url(keys.auth).length !== 16) return null;
  } catch {
    return null;
  }
  return { endpoint: url.href, p256dh: keys.p256dh, auth: keys.auth };
}

// A new VAPID key pair -> { publicKey (base64url, 65-byte raw point), privateJwk (JSON string) }.
export async function makeVapidKeys() {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const raw = await crypto.subtle.exportKey('raw', pair.publicKey);
  const jwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
  return { publicKey: b64url(raw), privateJwk: JSON.stringify(jwk) };
}

// The Authorization header proving the push comes from us (a signed JWT, valid 12 hours). It's
// made once per push service and reused for an hour, so a notification doesn't wait for a new
// signature each time.
const vapidCache = new Map(); // push service origin -> { value, until }
let signingKey = null; // [privateJwk, CryptoKey]

async function vapidHeader(endpoint, vapid, subject) {
  const aud = new URL(endpoint).origin;
  const cached = vapidCache.get(aud);
  if (cached && cached.until > Date.now() && cached.k === vapid.publicKey) return cached.value;
  const header = b64url(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = b64url(enc.encode(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: subject })));
  if (!signingKey || signingKey[0] !== vapid.privateJwk) {
    signingKey = [vapid.privateJwk, await crypto.subtle.importKey('jwk', JSON.parse(vapid.privateJwk), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign'])];
  }
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signingKey[1], enc.encode(`${header}.${claims}`));
  const value = `vapid t=${header}.${claims}.${b64url(sig)}, k=${vapid.publicKey}`;
  vapidCache.set(aud, { value, until: Date.now() + 3600 * 1000, k: vapid.publicKey });
  return value;
}

async function hkdf(salt, ikm, info, bytes) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, bytes * 8));
}

// RFC 8291: encrypt `payload` (bytes) for the device with public key p256dh and secret auth.
export async function encryptPayload(payload, p256dh, auth, { salt, serverKeys } = {}) {
  const uaPublic = fromB64url(p256dh);
  const authSecret = fromB64url(auth);
  const local = serverKeys || await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPublic = new Uint8Array(await crypto.subtle.exportKey('raw', local.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', uaPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, local.privateKey, 256));
  const ikm = await hkdf(authSecret, shared, concat(enc.encode('WebPush: info\0'), uaPublic, asPublic), 32);
  const recordSalt = salt || crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(recordSalt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(recordSalt, ikm, enc.encode('Content-Encoding: nonce\0'), 12);
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const plain = concat(payload, new Uint8Array([2])); // 2: the last (and only) record, no padding
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, plain));
  const rs = new Uint8Array([0, 0, 16, 0]); // record size 4096
  return concat(recordSalt, rs, new Uint8Array([asPublic.length]), asPublic, cipher);
}

// Send one notification. -> { result, status, reason }
//   result  'sent' | 'gone' (the subscription has expired: delete it) | 'failed'
//   status  the push service's HTTP status (0: couldn't reach it)
//   reason  for a failure, the start of the push service's answer (Apple sends e.g.
//           {"reason":"BadJwtToken"})
export async function sendPush(sub, data, vapid, subject) {
  const body = await encryptPayload(enc.encode(JSON.stringify(data)), sub.p256dh, sub.auth);
  let res;
  try {
    res = await fetch(sub.endpoint, {
      method: 'POST',
      headers: {
        Authorization: await vapidHeader(sub.endpoint, vapid, subject),
        'Content-Encoding': 'aes128gcm',
        'Content-Type': 'application/octet-stream',
        TTL: String(24 * 3600),
        Urgency: 'high',
        Topic: (data.tag || 'utt').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32) || 'utt',
      },
      body,
    });
  } catch (err) {
    return { result: 'failed', status: 0, reason: String(err?.message || err).slice(0, 200) };
  }
  if (res.ok) return { result: 'sent', status: res.status, reason: '' };
  const reason = (await res.text().catch(() => '')).slice(0, 200);
  return { result: res.status === 404 || res.status === 410 ? 'gone' : 'failed', status: res.status, reason };
}

// Which push service an address belongs to, in words.
export function pushService(endpoint) {
  const host = new URL(endpoint).hostname;
  if (/push\.apple\.com$/.test(host)) return 'Apple';
  if (/googleapis\.com$/.test(host)) return 'Google';
  if (/mozilla\.com$/.test(host)) return 'Mozilla';
  if (/windows\.com$/.test(host)) return 'Microsoft';
  return host;
}
