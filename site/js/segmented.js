// The sliding pickers (class "segmented": Light Mode / Dark Mode / System, X / O / Random, and
// the others). Tapping an option picks it, as before. This adds dragging: press on the black
// highlight, slide it along, and let go over the option you want. It snaps to the nearest one.
// Resting on an option for a moment (HOVER_PICK_MS) picks it there and then, before you let go:
// slide slowly across Appearance and the page changes to each look as you pass over it.
//
// Works with a mouse, a finger or a pen, for every picker on the page, including ones added
// later. Picking by dragging is the same as tapping that option (the form and the Appearance
// setting see an ordinary change).

const MOVE_PX = 4; // a press that moves less than this is a tap, not a drag
const HOVER_PICK_MS = 250; // resting this long on an option while dragging picks it
let ignoreClicksUntil = 0; // just after a drag: the click that follows letting go is ignored

export function initSegmented() {
  document.addEventListener('pointerdown', start);
  // Letting go after a drag also counts as a click on the option the drag started on (or the
  // picker itself), which mustn't undo the pick.
  document.addEventListener('click', (c) => {
    if (Date.now() < ignoreClicksUntil && c.target.closest && c.target.closest('.segmented')) {
      c.preventDefault();
      c.stopPropagation();
    }
    ignoreClicksUntil = 0;
  }, true);
}

function start(e) {
  if (e.button !== 0 || !e.isPrimary) return;
  const box = e.target.closest('.segmented');
  if (!box) return;
  const labels = [...box.children].filter((el) => el.tagName === 'LABEL' && el.querySelector('input'));
  const from = labels.findIndex((l) => l.contains(e.target));
  // Only the picked option (the one under the highlight) can be dragged.
  if (from < 0 || !labels[from].querySelector('input').checked || labels.length < 2) return;

  const startX = e.clientX;
  const first = labels[0].offsetLeft;
  const last = labels[labels.length - 1].offsetLeft;
  const startLeft = labels[from].offsetLeft;
  let dragging = false;
  let over = from;
  let hoverTimer = null;

  // Picking an option is the same as tapping it: the form or setting sees an ordinary change.
  const pick = (i) => {
    const input = labels[i].querySelector('input');
    if (input.checked || input.disabled) return;
    input.checked = true;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  };

  const nearest = (left) => {
    let best = 0;
    labels.forEach((l, i) => { if (Math.abs(l.offsetLeft - left) < Math.abs(labels[best].offsetLeft - left)) best = i; });
    return best;
  };

  const move = (ev) => {
    if (ev.pointerId !== e.pointerId) return;
    const dx = ev.clientX - startX;
    if (!dragging) {
      if (Math.abs(dx) < MOVE_PX) return;
      dragging = true;
      try { box.setPointerCapture(e.pointerId); } catch {}
      box.classList.add('dragging');
    }
    ev.preventDefault();
    const left = Math.min(last, Math.max(first, startLeft + dx));
    box.style.setProperty('--drag-x', `${left - first}px`);
    // The option under the highlight shows in its colours while you drag.
    const now = nearest(left);
    if (now !== over || !labels[now].classList.contains('drag-over')) {
      labels.forEach((l, i) => l.classList.toggle('drag-over', i === now));
      over = now;
      // Still over it a moment later: pick it now, without waiting for you to let go.
      clearTimeout(hoverTimer);
      hoverTimer = setTimeout(() => pick(now), HOVER_PICK_MS);
    }
  };

  const end = (ev) => {
    if (ev.pointerId !== e.pointerId) return;
    document.removeEventListener('pointermove', move);
    document.removeEventListener('pointerup', end);
    document.removeEventListener('pointercancel', end);
    clearTimeout(hoverTimer);
    if (!dragging) return; // a tap: the label picks it, as always
    box.classList.remove('dragging');
    box.style.removeProperty('--drag-x');
    labels.forEach((l) => l.classList.remove('drag-over'));
    ignoreClicksUntil = Date.now() + 400;
    if (ev.type !== 'pointercancel') pick(over);
  };

  document.addEventListener('pointermove', move, { passive: false });
  document.addEventListener('pointerup', end);
  document.addEventListener('pointercancel', end);
}
