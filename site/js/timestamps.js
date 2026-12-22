// Dates and times in a conversation, for friends' messages (social.js) and game chat (app.js). It
// works like iMessage:
//   - a line in the middle with the day and time ("Today 3:42 PM") above the first message, above
//     the first one of each new day, and above one sent more than an hour after the one before.
//     (Apple doesn't say how long its gap is; an hour is our pick.)
//   - the day is Today, Yesterday, the weekday for the last week ("Monday 3:42 PM"), then the date
//     ("Mon, Dec 7 at 3:42 PM"), with the year if it isn't this one ("Dec 7, 2025 at 3:42 PM")
//   - every message's own time is hidden on the right: slide the conversation to the left and hold
//     to see them all (the same finger still scrolls up and down), let go and they slide away. On a trackpad, swipe left with two fingers. With
//     a mouse, rest the pointer on a message.
//
// needsStamp(at, before)   does a message sent at `at` get a line above it? before: when the one
//                          above it was sent (null: it's the first)
// stampLine(at)            that line
// timeText(d), shortWhen(d)   "3:42 PM"; and for "Read ...": the time, Yesterday, weekday or date
// slideForTimes(log)       makes a chat box slide. Its messages carry their time in data-time.
const GAP_MS = 60 * 60 * 1000;
const START_PX = 8;       // how far a finger moves before it counts as sliding
const WHEEL_HOLD_MS = 350; // a trackpad doesn't say when the fingers lift: this long after it stops

const startOfDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
// Whole days ago by the calendar (rounded, as a day can be 23 or 25 hours long).
const daysAgo = (d) => Math.round((startOfDay(new Date()) - startOfDay(d)) / 86400000);
const thisYear = (d) => d.getFullYear() === new Date().getFullYear();

export const timeText = (d) => d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });

// "Today", "Yesterday" or the weekday, or '' if it's longer ago than that.
function nearDay(d) {
  const n = daysAgo(d);
  if (n <= 0) return 'Today';
  if (n === 1) return 'Yesterday';
  return n < 7 ? d.toLocaleDateString(undefined, { weekday: 'long' }) : '';
}

export function shortWhen(d) {
  const day = nearDay(d);
  if (day === 'Today') return timeText(d);
  return day || d.toLocaleDateString(undefined, { year: '2-digit', month: 'numeric', day: 'numeric' });
}

export function needsStamp(at, before) {
  return !before || at - before > GAP_MS || at.toDateString() !== before.toDateString();
}

export function stampLine(at) {
  const near = nearDay(at);
  const li = document.createElement('li');
  li.className = 'msg-stamp';
  const day = document.createElement('strong');
  day.textContent = near || at.toLocaleDateString(undefined, thisYear(at)
    ? { weekday: 'short', month: 'short', day: 'numeric' }
    : { month: 'short', day: 'numeric', year: 'numeric' });
  li.append(day, `${near ? '' : ' at'} ${timeText(at)}`);
  return li;
}

export function slideForTimes(log) {
  let times = [];     // the time labels, only there while sliding
  let width = 0;      // how far it slides: the widest time
  let slide = 0;
  let touch = null;   // { id, x, y, on, at, speed } (y, at, speed: for scrolling meanwhile)
  let gliding = 0;    // the scroll still running on after a flick
  let wheelTimer = null;
  let clearTimer = null;

  // Puts each message's time just past the right edge, level with its bubble.
  function open() {
    clearTimeout(clearTimer);
    for (const t of times) t.remove();
    const rows = [...log.querySelectorAll('.msg[data-time]')].map((li) => ({ li, bubble: li.querySelector('.msg-text') })).filter((r) => r.bubble);
    times = rows.map(({ li, bubble }) => {
      const t = document.createElement('li');
      t.className = 'msg-time';
      t.setAttribute('aria-hidden', 'true');
      t.textContent = li.dataset.time;
      t.style.top = `${li.offsetTop + bubble.offsetTop + bubble.offsetHeight / 2}px`;
      return t;
    });
    log.append(...times);
    width = Math.max(0, ...times.map((t) => t.offsetWidth));
    log.style.setProperty('--times', `${width}px`);
    // My messages move over to make room. Theirs stay put, except long ones that would be in the way.
    for (const { li } of rows) {
      const over = li.offsetLeft + li.offsetWidth - (log.clientWidth - width);
      li.style.setProperty('--move', width ? Math.max(0, Math.min(1, over / width)) : 0);
    }
  }

  function moveTo(px) {
    if (!times.length) open();
    clearTimeout(clearTimer);
    log.classList.add('sliding');
    slide = Math.max(0, Math.min(width, px));
    log.style.setProperty('--slide', `${slide}px`);
  }

  function close() {
    log.classList.remove('sliding'); // it glides back (style.css)
    slide = 0;
    log.style.setProperty('--slide', '0px');
    clearTimeout(clearTimer);
    clearTimer = setTimeout(() => { for (const t of times) t.remove(); times = []; }, 300);
  }

  // A new message redrew the list while it's held open: put the times back.
  new MutationObserver(() => {
    if (log.classList.contains('sliding') && times.length && !times[0].isConnected) open();
  }).observe(log, { childList: true });

  // Once a touch is sliding, the browser leaves the rest of it to us, so scrolling up and down with
  // the same finger is done here, including running on for a moment after a flick.
  function scrollWith(e) {
    const dy = touch.y - e.clientY;
    const ms = Math.max(1, e.timeStamp - touch.at);
    log.scrollTop += dy;
    touch.speed = touch.speed * 0.6 + (dy / ms) * 0.4; // pixels per millisecond, smoothed
    touch.y = e.clientY;
    touch.at = e.timeStamp;
  }
  function glide(speed) {
    let last = performance.now();
    let top = log.scrollTop;
    const step = (now) => {
      const ms = Math.min(50, Math.max(0, now - last));
      last = now;
      top += speed * ms;
      speed *= 0.997 ** ms;
      log.scrollTop = top;
      const stuck = Math.abs(log.scrollTop - top) > 2; // the top or the end
      gliding = Math.abs(speed) > 0.03 && !stuck ? requestAnimationFrame(step) : 0;
    };
    gliding = requestAnimationFrame(step);
  }

  const canSlide = () => !log.classList.contains('editing') && Boolean(log.querySelector('.msg[data-time]'));

  log.addEventListener('pointerdown', (e) => {
    cancelAnimationFrame(gliding);
    if (e.pointerType === 'mouse') return; // dragging with a mouse selects text
    if (touch) { if (touch.on) close(); touch = null; return; } // a second finger
    if (canSlide()) touch = { id: e.pointerId, x: e.clientX, y: e.clientY, on: false, at: 0, speed: 0 };
  });
  log.addEventListener('pointermove', (e) => {
    if (!touch || e.pointerId !== touch.id) return;
    const dx = touch.x - e.clientX;
    if (!touch.on) {
      const dy = Math.abs(e.clientY - touch.y);
      if (Math.max(Math.abs(dx), dy) < START_PX) return;
      if (dx < dy) { touch = null; return; } // scrolling, or sliding the other way
      touch.on = true;
      touch.x = e.clientX; // from here, so it doesn't jump
      touch.y = e.clientY;
      touch.at = e.timeStamp;
      log.setPointerCapture(e.pointerId); // (and the message doesn't take it for a tap)
    }
    moveTo(touch.x - e.clientX);
    scrollWith(e);
  });
  // Keeps the browser from starting its own scroll halfway through (which would end the slide).
  log.addEventListener('touchmove', (e) => { if (touch?.on && e.cancelable) e.preventDefault(); }, { passive: false });
  const end = (e) => {
    if (!touch || e.pointerId !== touch.id) return;
    if (touch.on) {
      close();
      // Still moving when the finger lifted (not held still first).
      if (e.type === 'pointerup' && e.timeStamp - touch.at < 60 && Math.abs(touch.speed) > 0.1) glide(touch.speed);
    }
    touch = null;
  };
  log.addEventListener('pointerup', end);
  log.addEventListener('pointercancel', end);

  log.addEventListener('wheel', (e) => {
    cancelAnimationFrame(gliding);
    if (Math.abs(e.deltaX) <= Math.abs(e.deltaY) || e.ctrlKey || !canSlide()) return;
    if (!slide && e.deltaX < 0) return; // the other way: the browser's own "back" swipe
    e.preventDefault();
    moveTo(slide + e.deltaX);
    clearTimeout(wheelTimer);
    wheelTimer = setTimeout(close, WHEEL_HOLD_MS);
  }, { passive: false });
}
