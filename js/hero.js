// The little board on the home screen: plays a short game on a loop, so it's clear at a glance
// what the game is. X wins the centre board with a diagonal, then it starts over.
import { markSvg, strikeSvg } from './marks.js?v=1';
import { winningLine } from './game.js';

// [board, cell]. Each move sends the other player to the board matching its cell.
const MOVES = [[4, 0], [0, 4], [4, 8], [8, 4], [4, 4]];
const STEP_MS = 1000;   // between moves
const HOLD_MS = 2600;   // how long the finished position stays up

let boardEl = null;
let timer = null;
let step = 0;
let running = false;

function cellAt(b, c) {
  return boardEl.children[b].children[c];
}

function build() {
  boardEl.innerHTML = '';
  for (let b = 0; b < 9; b++) {
    const small = document.createElement('div');
    small.className = 'small-board';
    for (let c = 0; c < 9; c++) {
      const cell = document.createElement('div');
      cell.className = 'cell';
      small.append(cell);
    }
    boardEl.append(small);
  }
  boardEl.classList.remove('hero-fade');
}

function highlight(b) {
  for (const [i, small] of [...boardEl.children].entries()) small.classList.toggle('playable', i === b);
}

function place([b, c], role, animate) {
  const cell = cellAt(b, c);
  const mark = markSvg(role, false);
  if (animate) { mark.classList.add('animate'); mark.style.setProperty('--since', '0ms'); }
  cell.append(mark);
  cell.classList.add(role, 'filled');
}

// Mark the centre board won once its three X's are in.
function finish(animate) {
  highlight(-1);
  const small = boardEl.children[4];
  const cells = [...small.children].map((el) => (el.classList.contains('X') ? 'X' : el.classList.contains('O') ? 'O' : null));
  const line = winningLine(cells);
  small.classList.add('won', 'won-X');
  const strike = strikeSvg(line, 'X', 'strike-small');
  const overlay = document.createElement('div');
  overlay.className = 'board-owner X';
  overlay.append(markSvg('X', false));
  for (const el of [strike, overlay]) {
    if (animate) { el.classList.add('animate'); el.style.setProperty('--since', '0ms'); }
    small.append(el);
  }
}

function tick() {
  if (!running) return;
  if (step < MOVES.length) {
    place(MOVES[step], step % 2 ? 'O' : 'X', true);
    step++;
    if (step < MOVES.length) {
      // Light up the board the next player is sent to, a beat after the move.
      const next = MOVES[step][0];
      timer = setTimeout(() => { highlight(next); timer = setTimeout(tick, STEP_MS * 0.6); }, STEP_MS * 0.4);
    } else {
      timer = setTimeout(() => { finish(true); timer = setTimeout(tick, HOLD_MS); }, 250);
    }
    return;
  }
  // Fade out, then start again.
  boardEl.classList.add('hero-fade');
  timer = setTimeout(() => { build(); step = 0; highlight(MOVES[0][0]); timer = setTimeout(tick, STEP_MS * 0.7); }, 450);
}

export function start() {
  boardEl = document.getElementById('hero-board');
  if (!boardEl || running) return;
  build();
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) {
    // No animation: just show the finished position.
    MOVES.forEach((m, i) => place(m, i % 2 ? 'O' : 'X', false));
    finish(false);
    return;
  }
  running = true;
  step = 0;
  highlight(MOVES[0][0]);
  timer = setTimeout(tick, STEP_MS * 0.7);
}

export function stop() {
  running = false;
  clearTimeout(timer);
  timer = null;
}

// Don't run in a background tab.
document.addEventListener('visibilitychange', () => {
  if (!boardEl || !document.getElementById('screen-home') || document.getElementById('screen-home').hidden) return;
  if (document.hidden) stop(); else start();
});
