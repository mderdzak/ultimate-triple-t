// Service worker: what makes the installed app (Home Screen / Dock) start fast, show a proper
// screen when there's no connection, and show notifications.
//
//   - Pages always come from the network (never the browser's saved copy), so the app is never out
//     of date. With no connection,
//     offline.html is shown instead of an error.
//   - Versioned files (anything with ?v= in its address), the fonts and the icons are kept after
//     their first download and reused, so the app opens almost instantly. A new version of a file
//     has a new ?v=, so it's fetched fresh. Each time one is used from the cache, it's also
//     checked again in the background and replaced if it differs: Cloudflare Pages ignores the
//     ?v= part, so a file fetched while an update was still going live could be the previous
//     version, and it would otherwise stay wrong for good (this happened once: the start screen
//     had the new page with the old styles and scripts).
//   - Requests to the game server (another address) are never touched or stored: games, chats,
//     messages and sign-ins always go straight to the server.
//   - Push messages (a friend's message or game invitation, see server/src/webpush.js) become
//     notifications; tapping one opens that conversation in the app. For a friend's message, the
//     game server is told it arrived, so the friend sees "Delivered".

// Changing this empties every device's cache of files when the new service worker starts. It went
// to v2 to clear copies fetched while an update was going live (see above).
const VERSION = 'v2';
const SHELL_CACHE = `utt-shell-${VERSION}`;
const ASSET_CACHE = `utt-assets-${VERSION}`;
// The game server (the same address as in js/config.js, which a service worker can't import).
const SERVER_URL = ['localhost', '127.0.0.1'].includes(self.location.hostname)
  ? 'http://localhost:8787'
  : 'https://ultimate-triple-t-server.mderdzak.workers.dev';
const OFFLINE_URL = 'offline.html';
const PRECACHE = [
  OFFLINE_URL,
  'css/offline.css?v=2',
  'js/offline.js?v=1',
  'fonts/fonts.css?v=1',
  'fonts/source-serif-4-latin-normal.woff2',
  'favicon.svg',
  'icons/icon-192.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(SHELL_CACHE).then((cache) => cache.addAll(PRECACHE)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) {
      if (key !== SHELL_CACHE && key !== ASSET_CACHE) await caches.delete(key);
    }
    await self.clients.claim();
  })());
});

// Files that never change once published (their address changes instead).
function isStatic(url) {
  return url.searchParams.has('v') || url.pathname.includes('/fonts/') || url.pathname.includes('/icons/');
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return; // the game server: always straight through

  if (request.mode === 'navigate') {
    event.respondWith(freshPage(request).catch(offlinePage));
    return;
  }
  if (isStatic(url)) {
    event.respondWith((async () => {
      const cached = await keptCopy(request);
      if (cached) {
        event.waitUntil(refresh(request)); // in the background; the app doesn't wait for it
        return cached;
      }
      const response = await fetch(request);
      if (response.ok && response.type === 'basic') {
        const cache = await caches.open(ASSET_CACHE);
        await cache.put(request, response.clone());
      }
      return response;
    })());
  }
});

// A page, always straight from the site. Never the browser's own saved copy: when Safari (the Mac
// app especially) reopens a window, it asks for whatever copy it saved earlier without checking
// it's current, which brought back an old version of the app.
async function freshPage(request) {
  try {
    return await fetch(request.url, { cache: 'no-store', credentials: 'same-origin', redirect: 'manual' });
  } catch {
    return fetch(request); // a browser that won't take those options (or offline: then it fails too)
  }
}

// The "no connection" screen. The site sends offline.html on to /offline, and Safari refuses to
// show a page that came through a redirect, so it's handed over as a fresh copy.
async function offlinePage() {
  const kept = await caches.match(OFFLINE_URL);
  if (!kept) return Response.error();
  if (!kept.redirected) return kept;
  return new Response(await kept.blob(), { status: 200, headers: kept.headers });
}

// A copy kept by this version of the service worker (never one left in an older cache).
async function keptCopy(request) {
  return (await (await caches.open(SHELL_CACHE)).match(request))
    || (await (await caches.open(ASSET_CACHE)).match(request));
}

// Fetch a kept file again (asking the server whether it changed, so usually a tiny answer) and keep
// the latest copy where the old one was. Offline or an error: the kept copy stays.
async function refresh(request) {
  try {
    const response = await fetch(request, { cache: 'no-cache' });
    if (!response.ok || response.type !== 'basic') return;
    const shell = await caches.open(SHELL_CACHE);
    const cache = (await shell.match(request)) ? shell : await caches.open(ASSET_CACHE);
    await cache.put(request, response);
  } catch {}
}

// ---------- notifications ----------

self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch { data = {}; }
  const title = typeof data.title === 'string' && data.title ? data.title.slice(0, 60) : 'Ultimate Tic Tac Toe';
  const body = typeof data.body === 'string' ? data.body.slice(0, 200) : '';
  // Only ever open a page of this app.
  const target = new URL(typeof data.url === 'string' ? data.url : './', self.registration.scope);
  const url = target.origin === self.location.origin ? target.href : self.registration.scope;
  if (data.delivered) event.waitUntil(tellDelivered(data.delivered));
  event.waitUntil(self.registration.showNotification(title, {
    body,
    icon: 'icons/icon-192.png',
    badge: 'icons/badge-96.png',
    tag: typeof data.tag === 'string' ? data.tag.slice(0, 60) : undefined,
    renotify: Boolean(data.tag),
    data: { url },
  }));
});

// Offline or an error: nothing lost, the app says so itself the next time it opens.
async function tellDelivered({ id, key }) {
  try {
    await fetch(`${SERVER_URL}/push/delivered`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, key }),
    });
  } catch {}
}

// The browser replaced (or dropped) this device's notification address: subscribe again with the
// same settings, so notifications stay on. The app tells the server the new address the next
// time it opens (js/push.js, relink).
self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil((async () => {
    if (event.newSubscription) return;
    const options = event.oldSubscription?.options;
    if (!options?.applicationServerKey) return;
    try {
      await self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: options.applicationServerKey });
    } catch {}
  })());
});

// Tapping a notification: bring the app to the front and open the conversation (or start it).
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = event.notification.data?.url || self.registration.scope;
  event.waitUntil((async () => {
    const windows = (await self.clients.matchAll({ type: 'window', includeUncontrolled: true }))
      .filter((client) => new URL(client.url).origin === self.location.origin);
    // The window you were last looking at first.
    windows.sort((a, b) => Number(b.focused) - Number(a.focused) || (b.visibilityState === 'visible') - (a.visibilityState === 'visible'));
    for (const client of windows) {
      // Bringing it forward can be refused (some browsers, or a window that's closing): then
      // try the next one, or open a new window.
      try {
        const shown = await client.focus();
        (shown || client).postMessage({ type: 'open', url });
        return;
      } catch {}
    }
    await self.clients.openWindow(url);
  })());
});
