// The installed app: registers the service worker (sw.js: fast start, offline screen,
// notifications), and opens the right conversation when a notification is tapped.

const USERNAME = /^[A-Za-z0-9_]{3,20}$/;

// openDm(username): show the conversation with that friend (once the friends list has loaded).
export function initPwa({ openDm }) {
  if (!('serviceWorker' in navigator)) return;
  // The site's Trusted Types policy (site/_headers) only allows script addresses made by this
  // policy, and this policy only makes one: our own service worker.
  let scriptUrl = 'sw.js';
  if (window.trustedTypes?.createPolicy) {
    const policy = window.trustedTypes.createPolicy('utt-sw', {
      createScriptURL: (url) => {
        if (url !== 'sw.js') throw new TypeError('Only the app\'s own service worker may be registered');
        return url;
      },
    });
    scriptUrl = policy.createScriptURL('sw.js');
  }
  navigator.serviceWorker.register(scriptUrl).catch(() => {});

  // A notification tapped while the app is open: sw.js passes on where it leads.
  navigator.serviceWorker.addEventListener('message', (e) => {
    if (e.data?.type === 'open' && typeof e.data.url === 'string') route(e.data.url, openDm);
  });

  // Opened from a notification: ./?dm=<friend>. Then tidy the address.
  if (route(location.href, openDm)) {
    const url = new URL(location.href);
    url.searchParams.delete('dm');
    history.replaceState(null, '', url.pathname + url.search + url.hash);
  }
}

function route(href, openDm) {
  let url;
  try { url = new URL(href, location.href); } catch { return false; }
  if (url.origin !== location.origin) return false;
  const dm = url.searchParams.get('dm');
  if (!dm || !USERNAME.test(dm)) return false;
  openDm(dm);
  return true;
}
