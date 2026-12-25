// In-app notifications: a card that drops in from the top of the screen, like a phone
// notification, while you're using the app or the website (any device, any browser). They say
// the same as the notification you'd have got with the app closed: a friend's message or game
// invitation, a friend request (or a request accepted), a friend waiting in the lobby, and
// what happened in one of your games while you're on another screen.
//
// show({ key, title, body, user, action, onOpen })
//   key      one card per key: a newer card with the same key replaces the old one (the same
//            friend's next message, the same game's next move)
//   title    bold first line; body: up to two lines under it
//   user     whose profile picture to show (else the app's icon)
//   action   { label, onClick }: a button on the card (Join, Play, View...)
//   onOpen   what tapping the card does
// Cards close by themselves after a few seconds (longer with a button), with ×, by swiping them
// up, or with Esc. Up to three show at once, newest on top.
//
// While the page is hidden (another tab, or the app in the background) nobody would see a card,
// so they wait. When you come back they show, unless notifications are on for this device: then
// you've already had them as notifications.
import { avatarEl } from './avatars.js?v=3';
import * as push from './push.js?v=20';

const SHOW_MS = 7000;
const ACTION_MS = 12000;
const MAX_SHOWN = 3;
const SWIPE_PX = 30;

const shown = new Map(); // key -> { el, timer, ms }
let pending = []; // cards that arrived while the page was hidden

const box = () => document.getElementById('banners');

export function show(card) {
  if (!card || !card.title) return;
  const c = { ...card, key: String(card.key || card.title) };
  if (document.hidden) {
    pending = pending.filter((p) => p.key !== c.key).concat(c).slice(-MAX_SHOWN);
    return;
  }
  render(c);
}

// Close the card for `key` (for example once you've opened that game anyway).
export function hide(key) {
  pending = pending.filter((p) => p.key !== String(key));
  const s = shown.get(String(key));
  if (s) dismiss(String(key));
}

function render(c) {
  const container = box();
  if (!container) return;
  if (shown.has(c.key)) remove(c.key);

  const el = document.createElement('div');
  el.className = 'banner';
  const main = document.createElement('button');
  main.type = 'button';
  main.className = 'banner-main';
  const pic = c.user ? avatarEl(c.user, '38px') : appIcon();
  pic.classList.add('banner-pic');
  const text = document.createElement('span');
  text.className = 'banner-text';
  const title = document.createElement('strong');
  title.className = 'banner-title';
  title.textContent = c.title;
  text.append(title);
  if (c.body) {
    const body = document.createElement('span');
    body.className = 'banner-body';
    body.textContent = c.body;
    text.append(body);
  }
  main.append(pic, text);
  main.addEventListener('click', (e) => {
    if (el.dataset.swiped) { e.preventDefault(); return; }
    dismiss(c.key);
    c.onOpen?.();
  });
  el.append(main);

  if (c.action) {
    const act = document.createElement('button');
    act.type = 'button';
    act.className = 'btn btn-small btn-primary banner-action';
    act.textContent = c.action.label;
    act.addEventListener('click', () => { dismiss(c.key); c.action.onClick(); });
    el.append(act);
  }

  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'banner-close';
  close.setAttribute('aria-label', 'Dismiss');
  close.textContent = '×';
  close.addEventListener('click', () => dismiss(c.key));
  el.append(close);

  swipeToDismiss(el, c.key);
  el.addEventListener('keydown', (e) => { if (e.key === 'Escape') dismiss(c.key); });
  // Pointing at a card (computers) keeps it open.
  el.addEventListener('mouseenter', () => clearTimeout(shown.get(c.key)?.timer));
  el.addEventListener('mouseleave', () => startTimer(c.key));

  container.prepend(el);
  shown.set(c.key, { el, timer: null, ms: c.action ? ACTION_MS : SHOW_MS });
  startTimer(c.key);
  // Too many: the oldest goes.
  while (shown.size > MAX_SHOWN) dismiss(shown.keys().next().value);
}

function startTimer(key) {
  const s = shown.get(key);
  if (!s) return;
  clearTimeout(s.timer);
  s.timer = setTimeout(() => dismiss(key), s.ms);
}

// Slide it away, then take it out.
function dismiss(key) {
  const s = shown.get(key);
  if (!s) return;
  shown.delete(key);
  clearTimeout(s.timer);
  s.el.classList.add('leaving');
  setTimeout(() => s.el.remove(), 220);
}

// At once, no animation (it's being replaced).
function remove(key) {
  const s = shown.get(key);
  if (!s) return;
  shown.delete(key);
  clearTimeout(s.timer);
  s.el.remove();
}

function appIcon() {
  const img = document.createElement('img');
  img.src = 'icons/icon-192.png';
  img.alt = '';
  img.width = 38;
  img.height = 38;
  return img;
}

// Drag a card upwards to send it away, like a phone notification.
function swipeToDismiss(el, key) {
  let startY = null;
  let dy = 0;
  el.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse') return;
    startY = e.clientY;
    dy = 0;
    delete el.dataset.swiped;
  });
  el.addEventListener('pointermove', (e) => {
    if (startY === null) return;
    dy = Math.min(0, e.clientY - startY);
    if (dy < -6) {
      el.dataset.swiped = '1';
      el.style.transform = `translateY(${dy}px)`;
      el.style.opacity = String(Math.max(0, 1 + dy / 80));
    }
  });
  const end = () => {
    if (startY === null) return;
    startY = null;
    if (dy < -SWIPE_PX) { dismiss(key); return; }
    el.style.transform = '';
    el.style.opacity = '';
    setTimeout(() => { delete el.dataset.swiped; }, 0);
  };
  el.addEventListener('pointerup', end);
  el.addEventListener('pointercancel', end);
}

// Back to the page: show what arrived meanwhile, unless it already came as notifications.
document.addEventListener('visibilitychange', async () => {
  if (document.hidden || !pending.length) return;
  const waiting = pending;
  pending = [];
  let notified = false;
  try { notified = await push.isOn(); } catch {}
  if (notified) return;
  for (const c of waiting) render(c);
});
