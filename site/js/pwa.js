// The installed app: registers the service worker (sw.js: fast start, offline screen,
// notifications), and opens the right place when a notification is tapped:
//   ./?dm=<friend>   that friend's conversation (a message or an invitation)
//   ./?play=<code>   a friend's game waiting in the lobby
//   ./?friends=1     the Friends screen (a friend request)
//   ./?game=<code>   your turn in one of your games you'd closed: that game
//   ./               (older notifications) the app reopens the game you last had on screen

const USERNAME = /^[A-Za-z0-9_]{3,20}$/;

// openDm(username): show the conversation with that friend (once the friends list has loaded).
// openGame(code): show the join screen for that game.
// openMyGame(code): show that game, one you're playing on this device.
// openFriends(): show the Friends screen.
export function initPwa({ openDm, openGame, openMyGame, openFriends }) {
  const open = { openDm, openGame, openMyGame, openFriends };
  // Opened from a notification: go there, then tidy the address.
  if (route(location.href, open)) {
    const url = new URL(location.href);
    url.searchParams.delete('dm');
    url.searchParams.delete('play');
    url.searchParams.delete('friends');
    url.searchParams.delete('game');
    history.replaceState(null, '', url.pathname + url.search + url.hash);
  }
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
    if (e.data?.type === 'open' && typeof e.data.url === 'string') route(e.data.url, open);
  });
}

function route(href, { openDm, openGame, openMyGame, openFriends }) {
  let url;
  try { url = new URL(href, location.href); } catch { return false; }
  if (url.origin !== location.origin) return false;
  const dm = url.searchParams.get('dm');
  if (dm && USERNAME.test(dm)) { openDm(dm); return true; }
  const play = url.searchParams.get('play');
  if (play && /^\d{6}$/.test(play)) { openGame(play); return true; }
  const game = url.searchParams.get('game');
  if (game && /^\d{6}$/.test(game)) { openMyGame(game); return true; }
  if (url.searchParams.get('friends')) { openFriends(); return true; }
  return false;
}
