// Replying to one message, for friends' messages (social.js) and game chat (app.js). It works like
// iMessage's inline replies:
//   - swipe a message to the right (two fingers on a trackpad), or pick Reply in its menu
//     (js/reactions.js), and the rest of the conversation blurs behind that message and its
//     replies: its thread. What you send there is a reply. Tap the blurred part, × or Esc to leave.
//   - in the conversation, a reply has the message it answers in outline above it, joined by a line.
//     If that message (or another reply in the thread) is right above, there's only the line.
//   - the message says "1 Reply", "2 Replies"... under it. Tap that, or the outline, for the thread.
//   - replying to a reply adds to the same thread; there are no threads inside threads
// Apple doesn't say what happens to replies when the message they answer is unsent. Here they stay,
// and the outline says it was unsent.
//
// A reply carries replyTo: the message its thread started from (an id, or { id, ... }).
//
// replyTools({ log, input, redraw, find, load }) makes the tools for one conversation box:
//   log      the list the messages are in (inside a .chat-box, which the thread covers)
//   input    the box you type in
//   redraw   () => draw the messages again
//   find     (id) => that message, if it's loaded
//   load     (id) => load back to that message, if it isn't (optional)
import { icon } from './message-edit.js?v=3';
import { sizeTyped } from './big-emoji.js?v=3';
import { slideForTimes } from './timestamps.js?v=2';

const START_PX = 10;    // how far a finger moves before it counts as swiping
const REPLY_PX = 48;    // swiped this far, letting go replies
const MOST_PX = 64;     // the message doesn't move further than this
const WHEEL_REST_MS = 250; // a trackpad doesn't say when the fingers lift: this long after it stops

const startOf = (m) => (m.replyTo && typeof m.replyTo === 'object' ? m.replyTo.id : m.replyTo) || null;

export function replyTools({ log, input, redraw, find, load }) {
  let open = null;           // the thread on screen: the id of the message it started from
  const drafts = new Map();  // what's typed but not sent, in each thread (null: the conversation)

  const panel = document.createElement('div');
  panel.className = 'thread';
  panel.hidden = true;
  panel.setAttribute('role', 'region');
  panel.setAttribute('aria-label', 'Replies');
  const closeButton = document.createElement('button');
  closeButton.type = 'button';
  closeButton.className = 'thread-close';
  closeButton.setAttribute('aria-label', 'Back to the conversation');
  closeButton.append(icon('close'));
  const threadLog = document.createElement('ol');
  threadLog.className = 'chat-log thread-log';
  threadLog.setAttribute('aria-live', 'polite');
  panel.append(closeButton, threadLog);
  log.after(panel);
  slideForTimes(threadLog);

  // ---------- opening and closing a thread ----------

  // Each thread keeps its own unsent text, and so does the conversation.
  function turnTo(id) {
    drafts.set(open, input.value);
    open = id;
    input.value = drafts.get(id) || '';
    sizeTyped(input);
    input.placeholder = id ? 'Reply' : 'Message…';
    panel.hidden = !id;
    log.classList.toggle('behind', Boolean(id));
    log.inert = Boolean(id);
  }

  function show(id) {
    if (open === id) return;
    turnTo(id);
    redraw();
    threadLog.scrollTop = threadLog.scrollHeight;
    if (!find(id)) load?.(id);
  }

  function reply(m) {
    show(startOf(m) || m.id);
    input.focus();
  }

  function close() {
    if (!open) return;
    const back = open;
    const inside = panel.contains(document.activeElement);
    turnTo(null);
    redraw();
    if (inside) log.querySelector(`.msg-replies[data-thread="${back}"]`)?.focus({ preventScroll: true });
  }

  // Another conversation or game: forget the thread and what was typed in it.
  function reset() {
    if (open) turnTo(null);
    drafts.clear();
  }

  closeButton.addEventListener('click', close);
  // Tapping beside the messages leaves the thread (not while editing one, or selecting text).
  threadLog.addEventListener('click', (e) => {
    if (e.target !== threadLog || threadLog.classList.contains('editing') || String(getSelection())) return;
    close();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || e.isComposing || !open || !panel.offsetParent) return;
    // Esc closes a message's menu, or stops editing, first.
    if (document.querySelector('.msg-menu') || threadLog.classList.contains('editing')) return;
    e.preventDefault();
    e.stopPropagation();
    close();
  }, true);

  // ---------- sending ----------

  // The message (id) to say I'm replying to: the last one in the thread, as the first may be unsent
  // or deleted by now. The server puts the reply in the same thread.
  function target(list) {
    if (!open) return null;
    const thread = list.filter((m) => !m.unsent && (m.id === open || startOf(m) === open));
    return thread.length ? thread[thread.length - 1].id : open;
  }

  // It couldn't be sent: put the text back where it was typed.
  function putBack(text, thread) {
    if (thread !== open) { drafts.set(thread, text); return; }
    input.value = text;
    sizeTyped(input);
  }

  // ---------- drawing ----------

  // The messages of the open thread, out of the whole list, or null if none is open.
  function pick(list) {
    if (!open) return null;
    const thread = list.filter((m) => m.id === open || (startOf(m) === open && !m.unsent));
    if (thread.length) return thread;
    reset(); // nothing left of it
    return null;
  }

  // What goes above a reply in the conversation: the message it answers, or only a line if the
  // message right above (prev) is in the same thread.
  function lead(m, prev, mine, prevMine, quote) {
    const id = startOf(m);
    const li = document.createElement('li');
    if (prev && !prev.unsent && (prev.id === id || startOf(prev) === id)) {
      li.className = `reply-line${mine ? ' mine' : ''}${mine === prevMine ? '' : ' across'}`;
      li.setAttribute('aria-hidden', 'true');
      return li;
    }
    const q = quote();
    li.className = `reply-quote${q.mine ? ' quotes-mine' : ''}${mine ? ' mine' : ''}`;
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `reply-original${q.side ? ` from-${q.side}` : ''}${q.gone || q.unsent ? ' gone' : ''}`;
    const text = document.createElement('span');
    text.textContent = q.gone ? 'Earlier message' : q.unsent ? 'Message unsent' : q.text;
    b.append(text);
    b.setAttribute('aria-label', `Reply to ${q.who ? `${q.who}: ` : ''}${text.textContent}. Show replies`);
    b.addEventListener('click', () => show(id));
    const line = document.createElement('i');
    line.setAttribute('aria-hidden', 'true');
    li.append(b, line);
    return li;
  }

  // "2 Replies" under a message that has some.
  function addCount(li, m, list) {
    const n = list.filter((x) => !x.unsent && startOf(x) === m.id).length;
    if (!n) return;
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'msg-replies';
    b.dataset.thread = m.id;
    b.textContent = n === 1 ? '1 Reply' : `${n} Replies`;
    b.addEventListener('click', () => show(m.id));
    li.append(b);
    li.classList.add('has-replies');
  }

  // For a message's menu. (In a thread, whatever you send is a reply already.)
  const actions = (m) => (open ? [] : [{ label: 'Reply', icon: 'reply', run: () => reply(m) }]);

  // ---------- "Read" ----------

  // How far I've read (a message id), when `seen` is the last one showing. With a thread open the
  // rest of the conversation is blurred, so this stops before the first message I couldn't see.
  // theirs: the other person's messages, oldest first. before: how far I'd read already.
  function lastRead(seen, theirs, before) {
    if (!open) return seen;
    let last = before;
    for (const m of theirs) {
      if (m.id <= before || m.unsent) continue;
      if (m.id > seen || (m.id !== open && startOf(m) !== open)) break;
      last = m.id;
    }
    return last;
  }

  // ---------- swiping a message to the right ----------

  let swipe = null; // { id, li, message, x, y, on, far }

  const messageAt = (el) => {
    const li = el.closest?.('.msg.can-reply');
    return li && !log.classList.contains('editing') && el.closest('.msg-text, .reply-hint') ? li : null;
  };

  function pull(s, px) {
    if (!s.li.isConnected) { // redrawn meanwhile
      s.li = log.querySelector(`.msg.can-reply[data-id="${s.message}"]`);
      if (!s.li) return false;
    }
    if (!s.li.querySelector('.reply-hint')) {
      const hint = document.createElement('span');
      hint.className = 'reply-hint';
      hint.setAttribute('aria-hidden', 'true');
      hint.append(icon('reply'));
      s.li.append(hint);
    }
    const moved = Math.max(0, Math.min(MOST_PX, px));
    s.far = moved >= REPLY_PX;
    s.li.classList.add('swiping');
    s.li.classList.toggle('far', s.far);
    s.li.style.setProperty('--reply', `${moved}px`);
    s.li.style.setProperty('--pulled', Math.min(1, moved / REPLY_PX));
    return true;
  }

  function letGo(s) {
    if (!s.li) return;
    s.li.classList.remove('swiping', 'far');
    s.li.style.setProperty('--reply', '0px');
    s.li.style.setProperty('--pulled', 0);
  }

  function replyTo(id) {
    const m = find(id);
    if (m && !m.unsent) reply(m);
  }

  log.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse') return; // dragging with a mouse selects text
    if (swipe) { letGo(swipe); swipe = null; return; } // a second finger
    const li = messageAt(e.target);
    if (li) swipe = { id: e.pointerId, li, message: Number(li.dataset.id), x: e.clientX, y: e.clientY, on: false, far: false };
  });
  log.addEventListener('pointermove', (e) => {
    if (!swipe || e.pointerId !== swipe.id) return;
    const dx = e.clientX - swipe.x;
    if (!swipe.on) {
      const dy = Math.abs(e.clientY - swipe.y);
      if (Math.max(Math.abs(dx), dy) < START_PX) return;
      if (dx < dy) { swipe = null; return; } // scrolling, or sliding left for the times
      swipe.on = true;
      swipe.x = e.clientX; // from here, so it doesn't jump
      log.setPointerCapture(e.pointerId); // (and the message doesn't take it for a tap)
    }
    if (!pull(swipe, e.clientX - swipe.x)) swipe = null;
  });
  // Keeps the browser from scrolling halfway through.
  log.addEventListener('touchmove', (e) => { if (swipe?.on && e.cancelable) e.preventDefault(); }, { passive: false });
  log.addEventListener('pointerup', (e) => {
    if (!swipe || e.pointerId !== swipe.id) return;
    const s = swipe;
    swipe = null;
    if (!s.on) return;
    letGo(s);
    if (s.far) replyTo(s.message);
  });
  log.addEventListener('pointercancel', (e) => {
    if (swipe?.id !== e.pointerId) return;
    letGo(swipe);
    swipe = null;
  });

  // Two fingers to the right on a trackpad, on a message.
  let wheel = null; // { li, message, moved, far }
  let wheelTimer = null;
  log.addEventListener('wheel', (e) => {
    if (e.ctrlKey || log.classList.contains('sliding')) return; // putting the times away
    if (!wheel) {
      const li = -e.deltaX > Math.abs(e.deltaY) ? messageAt(e.target) : null;
      if (!li) return;
      wheel = { li, message: Number(li.dataset.id), moved: 0, far: false };
    }
    e.preventDefault();
    e.stopImmediatePropagation(); // not the slide for times
    wheel.moved = Math.max(0, Math.min(MOST_PX, wheel.moved - e.deltaX));
    pull(wheel, wheel.moved);
    clearTimeout(wheelTimer);
    wheelTimer = setTimeout(() => {
      const w = wheel;
      wheel = null;
      letGo(w);
      if (w.far) replyTo(w.message);
    }, WHEEL_REST_MS);
  }, { passive: false, capture: true });

  return { thread: () => open, log: () => (open ? threadLog : log), pick, lead, addCount, actions, target, putBack, lastRead, reset };
}
