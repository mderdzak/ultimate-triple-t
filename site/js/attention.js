// Is someone really looking at a message? Used for "Read" under messages (social.js, app.js). A
// message only counts as read when it's on screen in the chat itself and somebody is there: a
// notification or pop-up about it isn't enough, nor is a computer left open on the conversation.
//
// someoneHere()        the app is on screen and in front, and has been used in the last minute
// lastSeen(log)        the id (data-id) of the lowest message showing in that chat box right now,
//                      0 if none is: scrolled away, off the screen or covered by something
// onLook(check)        calls check() whenever either of those may have changed
const HERE_MS = 60 * 1000;
const CHECK_MS = 200;

let lastUsed = Date.now(); // opening the app counts as using it
const checks = [];
let timer = null;

// On a computer another window can be in front of this one while it still shows. Phones have no
// such thing, and don't always say which app is in front.
const inFront = () => document.hasFocus() || !matchMedia('(hover: hover) and (pointer: fine)').matches;

export const someoneHere = () => !document.hidden && inFront() && Date.now() - lastUsed < HERE_MS;

export function lastSeen(log) {
  const box = log.getBoundingClientRect();
  const messages = [...log.querySelectorAll('.msg[data-id]')].reverse();
  for (const li of messages) {
    const bubble = li.querySelector('.msg-text');
    if (!bubble) continue; // being edited
    const r = bubble.getBoundingClientRect();
    if (!r.height) return 0; // the chat isn't on screen at all
    const x = r.left + r.width / 2;
    const y = r.top + Math.min(r.height / 2, 24);
    if (y < box.top || y > box.bottom) continue;
    if (li.contains(document.elementFromPoint(x, y))) return Number(li.dataset.id);
  }
  return 0;
}

export function onLook(check) { checks.push(check); }

function checkSoon() {
  timer ??= setTimeout(() => { timer = null; for (const check of checks) check(); }, CHECK_MS);
}
function used() {
  lastUsed = Date.now();
  checkSoon();
}
for (const type of ['pointerdown', 'pointermove', 'click', 'keydown', 'wheel', 'touchmove']) {
  document.addEventListener(type, used, { capture: true, passive: true });
}
window.addEventListener('focus', used);
document.addEventListener('visibilitychange', () => { if (!document.hidden) used(); });
// The chat also scrolls by itself when a message arrives, so scrolling isn't a sign of anyone.
document.addEventListener('scroll', checkSoon, { capture: true, passive: true });
window.addEventListener('resize', checkSoon);
