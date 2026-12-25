// Unsending and editing messages, for friends' messages (social.js) and game chat (app.js).
// It works like iMessage:
//   - your own message's menu (js/reactions.js) has Undo Send (for 2 minutes), Edit (for 15
//     minutes, up to 5 times) and Copy; other people's have Copy
//   - Undo Send pops the bubble, and leaves "You unsent a message" in the middle of the
//     conversation ("Bob unsent a message" for the other person)
//   - Edit turns the bubble into a text box, with × on its left to cancel and a blue ✓ on its
//     right to save, and the other messages fade back
//   - an edited message says "Edited" in blue under it, for both people. Tapping that shows what
//     it said before, above it, and the label becomes "Hide Edits"
// The limits are in rules.js; the server checks them too.
//
// messageTools({ log, redraw, error }) makes the tools for one conversation box:
//   log      () => the list element the messages are in
//   redraw   () => draw the messages again
//   error    (text) => show a problem under the messages ('' clears it)
// The functions it returns take `x`, a message as it's being drawn:
//   { key, m, mine, open, who, latest, change, edit, unsend }
//   key      a name for the message that stays the same when the list is redrawn
//   m        the message: { text, at, edits: [{ text, at }], unsent }
//   open     whether it can be changed at all right now (not in a finished game's chat)
//   who      the name of whoever sent it
//   latest   () => the message as it stands now, or undefined if it's no longer on screen
//   change   (fields) => change those fields of it on this page, and redraw
//   edit     async (text) => tell the server; unsend: async () => the same
import { whyNoEdit, whyNoUnsend } from './rules.js?v=9';
import { sizeTyped } from './big-emoji.js?v=3';

const POP_MS = 320;
const MAX_LENGTH = 500;

// This device's clock may be wrong, so the server says what time it is.
let clockOffset = 0;
export function setServerTime(now) {
  if (Number.isFinite(now)) clockOffset = now - Date.now();
}
const serverNow = () => Date.now() + clockOffset;

export function messageTools({ log, redraw, error }) {
  let editing = null;            // { key, el, box }
  const showing = new Set();     // the edited messages whose earlier versions are open (keys)
  const busy = new Set();        // the messages being unsent (keys)

  // ---------- the menu ----------

  const canEdit = (x) => x.open && x.mine && !whyNoEdit(x.m.at, (x.m.edits || []).length, serverNow());
  const canUnsend = (x) => x.open && x.mine && !whyNoUnsend(x.m.at, serverNow());

  function actions(x, bubble) {
    const list = [];
    if (canUnsend(x)) list.push({ label: 'Undo Send', icon: 'undo', run: () => unsend(x, bubble) });
    if (canEdit(x)) list.push({ label: 'Edit', icon: 'edit', run: () => startEdit(x) });
    list.push({ label: 'Copy', icon: 'copy', run: () => copy(x.m.text) });
    return list;
  }

  // ---------- unsending ----------

  async function unsend(x, bubble) {
    if (busy.has(x.key)) return;
    busy.add(x.key);
    error('');
    await pop(bubble);
    const before = x.latest();
    if (before && !before.unsent) {
      x.change({ text: '', edits: [], reactions: undefined, unsent: true });
      try {
        await x.unsend();
      } catch (err) {
        x.change({ text: before.text, edits: before.edits, reactions: before.reactions, unsent: false });
        if (x.latest()) error(err.message);
      }
    }
    busy.delete(x.key);
  }

  // What stays where an unsent message was.
  function unsentLine(x) {
    if (editing?.key === x.key) editing = null; // unsent on another device while being edited here
    showing.delete(x.key);
    const li = document.createElement('li');
    li.className = 'msg-unsent';
    li.textContent = x.mine ? 'You unsent a message' : `${x.who} unsent a message`;
    return li;
  }

  // ---------- editing ----------

  function startEdit(x, text = x.m.text) {
    error('');
    const el = document.createElement('form');
    el.className = 'msg-editor';
    const cancel = roundButton('button', 'msg-edit-cancel', 'Cancel editing', 'close');
    const save = roundButton('submit', 'msg-edit-save', 'Save edit', 'check');
    const box = document.createElement('textarea');
    box.rows = 1;
    box.maxLength = MAX_LENGTH;
    box.value = text;
    box.setAttribute('aria-label', 'Edit message');
    box.enterKeyHint = 'done';
    el.append(cancel, box, save);
    const close = () => { if (editing?.el === el) { editing = null; redraw(); } };
    box.addEventListener('input', () => { save.disabled = !box.value.trim(); fit(box); });
    box.addEventListener('keydown', (e) => {
      if (e.isComposing) return;
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
      if (e.key === 'Enter') { e.preventDefault(); el.requestSubmit(); }
    });
    cancel.addEventListener('click', close);
    el.addEventListener('submit', (e) => {
      e.preventDefault();
      const value = box.value.replace(/\s*\n\s*/g, ' ').trim();
      if (!value) return;
      editing = null;
      const m = x.latest();
      if (!m || m.unsent || value === m.text) redraw();
      else saveEdit(x, m, value);
    });
    editing = { key: x.key, el, box };
    redraw();
    box.focus();
    box.setSelectionRange(box.value.length, box.value.length);
    el.scrollIntoView({ block: 'nearest' });
  }

  // It shows at once, and goes back (with what you typed still in the box) if the server says no.
  async function saveEdit(x, before, text) {
    error('');
    x.change({ text, edits: [...(before.edits || []), { text: before.text, at: before.at }] });
    try {
      await x.edit(text);
    } catch (err) {
      x.change({ text: before.text, edits: before.edits });
      const m = x.latest();
      if (!m) return;
      if (!editing && canEdit({ ...x, m })) startEdit({ ...x, m }, text);
      error(err.message);
    }
  }

  // The text box for this message if it's being edited, or null.
  function editor(x) {
    if (editing?.key !== x.key) return null;
    if (!x.open) { editing = null; return null; } // the game ended meanwhile
    return editing.el;
  }

  // ---------- "Edited" ----------

  // Puts the label under an edited message, and its earlier versions above it when they're open.
  function addEdits(x, li, bubble) {
    const edits = x.m.edits || [];
    if (!edits.length) return;
    const open = showing.has(x.key);
    if (open) {
      const old = document.createElement('ol');
      old.className = 'msg-versions';
      old.setAttribute('aria-label', 'Earlier versions, oldest first');
      for (const v of edits) {
        const item = document.createElement('li');
        item.textContent = v.text;
        if (v.at) item.title = new Date(v.at).toLocaleString();
        old.append(item);
      }
      bubble.before(old);
    }
    const label = document.createElement('button');
    label.type = 'button';
    label.className = 'msg-edited';
    label.textContent = open ? 'Hide Edits' : 'Edited';
    label.setAttribute('aria-expanded', String(open));
    label.dataset.key = x.key;
    label.addEventListener('click', () => {
      if (open) showing.delete(x.key); else showing.add(x.key);
      redraw();
      // The label was redrawn: keep the keyboard on it.
      [...log().querySelectorAll('.msg-edited')].find((b) => b.dataset.key === x.key)?.focus({ preventScroll: true });
    });
    li.append(label);
    li.classList.add('has-edits');
  }

  // ---------- drawing ----------

  // Around a redraw, so the text box keeps the keyboard: call it before clearing the list, and
  // call what it returns once the list is filled again.
  function beforeRedraw() {
    const box = editing?.box;
    const focused = Boolean(box) && document.activeElement === box;
    const at = focused ? [box.selectionStart, box.selectionEnd] : null;
    return () => {
      const on = Boolean(editing) && log().contains(editing.el);
      log().classList.toggle('editing', on);
      if (!on) return;
      fit(editing.box);
      if (focused && editing.box === box) { box.focus({ preventScroll: true }); box.setSelectionRange(...at); }
    };
  }

  // Another conversation or screen: forget the box and the open versions.
  function reset() {
    editing = null;
    showing.clear();
  }

  return { actions, unsentLine, editor, addEdits, beforeRedraw, reset };
}

// As tall as what's typed (and emoji on their own show big, as they will in the message).
function fit(box) {
  sizeTyped(box);
  box.style.height = 'auto';
  box.style.height = `${box.scrollHeight}px`;
}

// The bubble bursts, like a balloon (just disappears if the device asks for less motion).
function pop(bubble) {
  if (!bubble.isConnected || matchMedia('(prefers-reduced-motion: reduce)').matches) return Promise.resolve();
  const bits = document.createElement('span');
  bits.className = 'pop-bits';
  bits.setAttribute('aria-hidden', 'true');
  for (let i = 0; i < 10; i++) {
    const bit = document.createElement('i');
    const angle = (i / 10) * 2 * Math.PI;
    bit.style.setProperty('--dx', `${Math.round(Math.cos(angle) * (bubble.offsetWidth / 2 + 14))}px`);
    bit.style.setProperty('--dy', `${Math.round(Math.sin(angle) * (bubble.offsetHeight / 2 + 14))}px`);
    bits.append(bit);
  }
  bubble.parentElement.append(bits);
  bits.style.left = `${bubble.offsetLeft + bubble.offsetWidth / 2}px`;
  bits.style.top = `${bubble.offsetTop + bubble.offsetHeight / 2}px`;
  bubble.classList.add('popping');
  return new Promise((done) => { setTimeout(done, POP_MS); });
}

async function copy(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    window.prompt('Copy this message:', text); // clipboard blocked: copy it by hand
  }
}

// ---------- icons ----------

const ICONS = {
  reply: 'M10 9V5l-7 6.5L10 18v-4c5 0 8 1.5 11 5c-.5-6-4-10-11-10z',
  undo: 'M12 3a9 9 0 1 0 0 18a9 9 0 0 0 0-18M8.5 10.5h5a2.5 2.5 0 0 1 0 5H11M10.5 8l-2.5 2.5l2.5 2.5',
  edit: 'M4 20l1-4L16.5 4.5a2.1 2.1 0 0 1 3 3L8 19zM14.5 6.5l3 3',
  copy: 'M9 8h10v13H9zM15 8V3H5v13h4',
  close: 'M7 7l10 10M17 7L7 17',
  check: 'M6 12.5l4 4L18 8',
};

export function icon(name) {
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(NS, 'path');
  path.setAttribute('d', ICONS[name]);
  svg.append(path);
  return svg;
}

function roundButton(type, className, label, iconName) {
  const b = document.createElement('button');
  b.type = type;
  b.className = `msg-edit-button ${className}`;
  b.setAttribute('aria-label', label);
  b.append(icon(iconName));
  return b;
}
