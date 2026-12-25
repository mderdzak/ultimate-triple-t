// Message reactions, for friends' messages (social.js) and game chat (app.js).
//
// Double-tap a message on a touch screen, or right-click it with a mouse, and a bubble opens just
// under it with ❤️ 👍 👎 😂 ‼️ ❓ (REACTIONS in rules.js). Tap one to react; the one you already
// left is highlighted, and tapping it again takes it off. Each player leaves at most one reaction
// per message. Under the reactions is a menu of what else can be done with the message (Undo Send,
// Edit, Copy: message-edit.js). Reactions show as a little pill on the bottom corner of the message; tapping the
// pill opens the bubble too (that's also the way in with a keyboard).
//
// reactable(bubble, { key, current, pick, actions, focusable })
//   bubble   the message's .msg-text element
//   key      a name for the message that stays the same when the list is redrawn (so a
//            double-tap still counts if a new message redraws the list between the two taps)
//   current  () => the reaction I left on it, or ''
//   pick     (emoji) => react with emoji, or take mine off with ''
//   actions  () => [{ label, icon, run }], the menu under the reactions
//   focusable  the bubble can be reached with Tab, and Enter opens this
// reactionsPill(list, open)
//   list     [{ emoji, mine, who }] (who: the player's name, or 'You')
//   open     opens the bubble (for the pill's own tap)
import { icon } from './message-edit.js?v=3';
import { REACTIONS, REACTION_NAMES } from './rules.js?v=9';

const DOUBLE_TAP_MS = 350;
const DOUBLE_TAP_PX = 30;
const GAP = 6; // between the message and the bubble

let lastTap = null; // { key, at, x, y }
let lastPointer = 'mouse';
let picker = null; // { el, bubble, pick, current }

export function reactable(bubble, { key, current, pick, actions = () => [], focusable = false }) {
  bubble.classList.add('reactable');
  const open = () => openPicker(bubble, current(), pick, actions());
  bubble.addEventListener('pointerdown', (e) => { lastPointer = e.pointerType; });
  bubble.addEventListener('pointerup', (e) => {
    if (e.pointerType === 'mouse' || e.target.closest('button, a, input')) return;
    const now = Date.now();
    const prev = lastTap;
    if (prev && prev.key === key && now - prev.at < DOUBLE_TAP_MS
      && Math.hypot(e.clientX - prev.x, e.clientY - prev.y) < DOUBLE_TAP_PX) {
      lastTap = null;
      e.preventDefault();
      open();
    } else {
      lastTap = { key, at: now, x: e.clientX, y: e.clientY };
    }
  });
  if (focusable) {
    bubble.tabIndex = 0;
    bubble.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' || e.target !== bubble) return;
      e.preventDefault();
      open();
    });
  }
  bubble.addEventListener('contextmenu', (e) => {
    // A long press on a touch screen keeps doing what it normally does (select or copy text).
    if (lastPointer === 'touch' || e.target.closest('button, a, input')) return;
    e.preventDefault();
    open();
  });
}

export function reactionsPill(list, open) {
  if (!list.length) return null;
  const pill = document.createElement('button');
  pill.type = 'button';
  pill.className = 'msg-reactions';
  // Two of the same reaction show once, with a 2.
  const counts = new Map();
  for (const r of list) counts.set(r.emoji, (counts.get(r.emoji) || 0) + 1);
  for (const [emoji, n] of counts) {
    const s = document.createElement('span');
    s.className = 'msg-reaction';
    s.textContent = emoji;
    if (n > 1) {
      const c = document.createElement('small');
      c.textContent = n;
      s.append(c);
    }
    pill.append(s);
  }
  const words = list.map((r) => `${r.who}: ${REACTION_NAMES[r.emoji] || r.emoji}`).join(', ');
  pill.title = list.map((r) => `${r.who} ${r.emoji}`).join(' · ');
  if (open) {
    pill.setAttribute('aria-label', `Reactions: ${words}. Change your reaction`);
    pill.addEventListener('click', (e) => { e.stopPropagation(); open(); });
  } else {
    pill.setAttribute('aria-label', `Reactions: ${words}`);
    pill.disabled = true;
  }
  return pill;
}

// Opens the bubble, and the menu if there are any actions, under `bubble` (above it if there's no
// room below).
export function openPicker(bubble, current, pick, actions = []) {
  closePicker();
  const el = document.createElement('div');
  el.className = 'msg-menu';
  const row = document.createElement('div');
  row.className = 'reaction-picker';
  row.setAttribute('role', 'toolbar');
  row.setAttribute('aria-label', 'React to this message');
  for (const emoji of REACTIONS) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `reaction-choice${emoji === current ? ' chosen' : ''}`;
    b.textContent = emoji;
    b.setAttribute('aria-label', REACTION_NAMES[emoji]);
    b.setAttribute('aria-pressed', String(emoji === current));
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      closePicker();
      pick(emoji === current ? '' : emoji);
    });
    row.append(b);
  }
  el.append(row);
  if (actions.length) {
    const menu = document.createElement('div');
    menu.className = 'msg-actions';
    menu.setAttribute('role', 'group');
    menu.setAttribute('aria-label', 'Message options');
    for (const a of actions) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'msg-action';
      b.append(a.label, icon(a.icon));
      b.addEventListener('click', (e) => { e.stopPropagation(); closePicker(); a.run(); });
      menu.append(b);
    }
    el.append(menu);
  }
  el.addEventListener('keydown', (e) => {
    const buttons = [...el.querySelectorAll('button')];
    const i = buttons.indexOf(document.activeElement);
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
    if (step) {
      e.preventDefault();
      const n = (i + step + buttons.length) % buttons.length;
      buttons[n].focus();
    }
  });
  document.body.append(el);
  picker = { el, bubble };
  place();
  bubble.classList.add('reacting');
  // From the keyboard (the pill, or the message itself), focus moves into the bubble.
  if (bubble.contains(document.activeElement)) (el.querySelector('.chosen') || el.querySelector('button')).focus();
}

export function closePicker() {
  if (!picker) return;
  picker.el.remove();
  picker.bubble.classList.remove('reacting');
  picker = null;
}

// Lines the bubble up with the message: its left edge with theirs, its right edge with mine,
// kept on screen.
function place() {
  const { el, bubble } = picker;
  const r = bubble.getBoundingClientRect();
  const w = el.offsetWidth;
  const h = el.offsetHeight;
  const vw = document.documentElement.clientWidth;
  const vh = window.visualViewport ? window.visualViewport.height : window.innerHeight;
  const mine = Boolean(bubble.closest('.msg.mine'));
  let left = mine ? r.right - w : r.left;
  left = Math.max(8, Math.min(left, vw - w - 8));
  let top = r.bottom + GAP;
  let below = true;
  if (top + h > vh - 8 && r.top - GAP - h > 8) { top = r.top - GAP - h; below = false; }
  top = Math.max(8, Math.min(top, vh - h - 8)); // no room either side: over the message
  el.style.left = `${Math.round(left)}px`;
  el.style.top = `${Math.round(top)}px`;
  el.classList.toggle('mine', mine);
  el.classList.toggle('above', !below);
  el.style.transformOrigin = `${mine ? 'right' : 'left'} ${below ? 'top' : 'bottom'}`;
}

// Tapping or clicking anywhere else, Esc, scrolling or resizing closes it.
document.addEventListener('pointerdown', (e) => {
  if (picker && !picker.el.contains(e.target)) closePicker();
}, true);
document.addEventListener('keydown', (e) => {
  if (picker && e.key === 'Escape') {
    const bubble = picker.bubble;
    closePicker();
    (bubble.querySelector('.msg-reactions') || bubble).focus();
  }
});
document.addEventListener('scroll', (e) => {
  if (picker && !picker.el.contains(e.target)) closePicker();
}, true);
window.addEventListener('resize', closePicker);
