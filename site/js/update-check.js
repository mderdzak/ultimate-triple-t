// Makes sure the app on screen is the latest version.
//
// An installed app (especially on a Mac) can show a copy of the app that was loaded long ago:
// the window may have stayed open in the background, or the browser may bring back a page it
// kept in memory, instead of loading it again. So whenever the app opens or comes back on
// screen, it asks the site which version is current (the ?v= number on js/app.js in
// index.html, which goes up with every update) and, if this copy is older, reloads once.
//
// At most one reload per newer version per window: if a reload still brings back the old copy,
// it doesn't keep trying (no reload loops).

const TRIED_KEY = 'utt-reloaded-for';
const CHECK_EVERY_MS = 60 * 1000; // coming back on screen checks again after this long

let lastCheck = 0;

// running: the ?v= number this copy of js/app.js was loaded with.
export function initUpdateCheck(running) {
  if (!/^\d+$/.test(running || '')) return;
  const check = async (always = false) => {
    if (!always && Date.now() - lastCheck < CHECK_EVERY_MS) return;
    lastCheck = Date.now();
    let latest;
    try {
      // The site's main page, straight from the site (never a stored copy).
      const res = await fetch(new URL('../', import.meta.url), { cache: 'no-store' });
      if (!res.ok) return;
      latest = (await res.text()).match(/js\/app\.js\?v=(\d+)/)?.[1];
    } catch {
      return; // offline: keep what's on screen
    }
    if (!latest || Number(latest) <= Number(running)) return;
    try {
      if (sessionStorage.getItem(TRIED_KEY) === latest) return;
      sessionStorage.setItem(TRIED_KEY, latest);
    } catch {
      return; // can't remember that we tried, so don't risk reloading over and over
    }
    location.reload();
  };
  check(true);
  // A page the browser kept in memory and brought back (instead of loading it again).
  addEventListener('pageshow', (e) => { if (e.persisted) check(true); });
  // The app brought back on screen after being in the background.
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') check(); });
}
