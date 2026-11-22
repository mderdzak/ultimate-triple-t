// The little board on the home screen: plays a new random game on every loop, so it's clear at a
// glance what the game is. Moves follow the real rules (game.js). The players are random but not
// clueless: they nearly always take a small board they can win (preferring one that helps on the
// big board), often set up two in a row, and sometimes block. That way boards get won and most
// games end with a winner in about 35 moves. After a game it holds, fades, and starts a new one.
import { markSvg, strikeSvg } from './marks.js?v=2';
import { LINES, newBoardState, playableBoards, applyMove, lineWinner, winningLine } from './game.js';

const STEP_MS = 800;     // between moves
// How long a move takes to draw in (the .animate rules in css/style.css): an X is two strokes,
// 0.3 s each with the second starting 140 ms in; an O is one. Winning a small board adds its
// strike and big mark, done 800 ms after the move.
const DRAW_MS = { X: 440, O: 300 };
const BOARD_WIN_MS = 800;
const GREY_AFTER_MS = 100;   // after the move has finished drawing, the played board goes grey...
const YELLOW_AFTER_MS = 100; // ...and this long after that, the next board turns yellow
const HOLD_MS = 2600;    // how long the final position stays up
const MAX_MOVES = 60;    // a game that runs this long just ends there (very rare)

let boardEl = null;
let timer = null;
let running = false;
let state = null;

const rand = (n) => Math.floor(Math.random() * n);
const pick = (list) => list[rand(list.length)];

function legalMoves(s) {
  return playableBoards(s).flatMap((b) => s.boards[b].flatMap((v, c) => (v ? [] : [[b, c]])));
}

// Would `role` playing (b, c) complete three in a row on that small board?
function winsBoard(s, [b, c], role) {
  const cells = s.boards[b].slice();
  cells[c] = role;
  return lineWinner(cells) === role;
}

// Would `role` taking square i of a 3 x 3 grid leave them one square from a line?
function threatens(cells, i, role) {
  const next = cells.slice();
  next[i] = role;
  return LINES.some((line) => line.includes(i)
    && line.filter((j) => next[j] === role).length === 2 && line.some((j) => !next[j]));
}

// How much winning small board b helps `role` on the big board: 2 wins the game, 1 sets up a line.
function bigValue(s, b, role) {
  const winners = s.boardWinners.slice();
  winners[b] = role;
  if (lineWinner(winners) === role) return 2;
  return threatens(s.boardWinners, b, role) ? 1 : 0;
}

function chooseMove(s) {
  const moves = legalMoves(s);
  const me = s.turn;
  const them = me === 'X' ? 'O' : 'X';
  const winning = moves.filter((m) => winsBoard(s, m, me));
  if (winning.length && Math.random() < 0.95) {
    const best = Math.max(...winning.map(([b]) => bigValue(s, b, me)));
    return pick(winning.filter(([b]) => bigValue(s, b, me) === best));
  }
  const blocking = moves.filter((m) => winsBoard(s, m, them));
  if (blocking.length && Math.random() < 0.4) return pick(blocking);
  const setup = moves.filter(([b, c]) => threatens(s.boards[b], c, me));
  if (setup.length && Math.random() < 0.6) return pick(setup);
  return pick(moves);
}

function build() {
  boardEl.replaceChildren();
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

function animateIn(el, animate) {
  if (animate) { el.classList.add('animate'); el.style.setProperty('--since', '0ms'); }
}

// The small boards currently lit yellow.
function lit() {
  return [...boardEl.children].flatMap((small, i) => (small.classList.contains('playable') ? [i] : []));
}

function highlight(boards) {
  for (const [i, small] of [...boardEl.children].entries()) small.classList.toggle('playable', boards.includes(i));
}

// Draw one move, plus the small board's result if it decided one.
function drawMove({ player, board, cell }, animate) {
  const small = boardEl.children[board];
  const cellEl = small.children[cell];
  const mark = markSvg(player, false);
  animateIn(mark, animate);
  cellEl.append(mark);
  cellEl.classList.add(player, 'filled');

  const owner = state.boardWinners[board];
  if (!owner || small.classList.contains('won')) return;
  small.classList.add('won', `won-${owner}`);
  const overlay = document.createElement('div');
  overlay.className = `board-owner ${owner}`;
  if (owner === 'D') {
    overlay.textContent = 'Draw';
  } else {
    const strike = strikeSvg(winningLine(state.boards[board]), owner, 'strike-small');
    animateIn(strike, animate);
    small.append(strike);
    overlay.append(markSvg(owner, false));
  }
  animateIn(overlay, animate);
  small.append(overlay);
}

// The line across the big board when someone wins the game.
function drawGameWin(animate) {
  const line = winningLine(state.boardWinners);
  if (!line) return;
  for (const b of line) boardEl.children[b].classList.add('won-line');
  const strike = strikeSvg(line, state.winner, 'strike-big');
  animateIn(strike, animate);
  boardEl.append(strike);
}

function newGame() {
  state = newBoardState();
  build();
}

function tick() {
  if (!running) return;
  if (state.status === 'active' && state.moves.length < MAX_MOVES) {
    const [b, c] = chooseMove(state);
    const player = state.turn;
    const hadOwner = Boolean(state.boardWinners[b]);
    state = applyMove(state, b, c);
    drawMove(state.moves[state.moves.length - 1], true);
    if (state.status === 'active' && state.moves.length < MAX_MOVES) {
      // The board just played in stays yellow until the move has finished drawing, plus a beat,
      // then goes grey; a beat later the board the next player is sent to turns yellow. A board
      // that stays playable (sent back to the same one) stays yellow throughout.
      const drawn = !hadOwner && state.boardWinners[b] ? BOARD_WIN_MS : DRAW_MS[player];
      const next = playableBoards(state);
      timer = setTimeout(() => {
        highlight(lit().filter((i) => next.includes(i)));
        timer = setTimeout(() => { highlight(next); timer = setTimeout(tick, STEP_MS * 0.6); }, YELLOW_AFTER_MS);
      }, drawn + GREY_AFTER_MS);
    } else {
      highlight([]);
      drawGameWin(true);
      timer = setTimeout(tick, HOLD_MS + (state.winner ? 900 : 0));
    }
    return;
  }
  // Fade out, then a new game.
  boardEl.classList.add('hero-fade');
  timer = setTimeout(() => {
    newGame();
    highlight(playableBoards(state));
    timer = setTimeout(tick, STEP_MS);
  }, 450);
}

export function start() {
  boardEl = document.getElementById('hero-board');
  if (!boardEl || running) return;
  newGame();
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) {
    // No animation: show a random game partway through.
    while (state.status === 'active' && state.moves.length < 24) {
      const [b, c] = chooseMove(state);
      state = applyMove(state, b, c);
      drawMove(state.moves[state.moves.length - 1], false);
    }
    drawGameWin(false);
    return;
  }
  running = true;
  highlight(playableBoards(state));
  timer = setTimeout(tick, STEP_MS);
}

export function stop() {
  running = false;
  clearTimeout(timer);
  timer = null;
}

// Don't run in a background tab.
document.addEventListener('visibilitychange', () => {
  const home = document.getElementById('screen-home');
  if (!boardEl || !home || home.hidden) return;
  if (document.hidden) stop(); else start();
});
