// The computer player and the move review: a small game engine for Ultimate Tic Tac Toe.
//
// It plays the same rules as js/game.js, but keeps the board in a compact form so it can look
// at hundreds of thousands of positions a second. It's used in two ways:
//   chooseMove(moves, level)   the computer's next move, at one of three skill levels
//   analyseGame(moves, ...)    for every move of a finished game: how good it was, what the
//                              best move was, and facts that explain why (js/review.js turns
//                              those into sentences)
// It has no access to the page. js/engine-worker.js runs it in the background, and js/coach.js
// is how the page talks to it.
//
// How it judges a position: each small board gets a rough chance of being won by X and by O,
// from the lines each side can still make there. Those chances are multiplied along each line
// of the big board (three boards in a row), so boards that line up with ones you've already won
// count for more. It then looks a number of moves ahead (each side picking its best reply) and
// keeps the score of the best line it finds.
//
// Boards and squares are numbered 0-8, left to right, top to bottom, as in js/game.js.

const LINES = [
  [0, 1, 2], [3, 4, 5], [6, 7, 8],
  [0, 3, 6], [1, 4, 7], [2, 5, 8],
  [0, 4, 8], [2, 4, 6],
];
const LINE_MASKS = LINES.map((l) => l.reduce((m, i) => m | (1 << i), 0));
const FULL = 511;

// WIN[mask]: those squares contain three in a row.
const WIN = new Uint8Array(512);
for (let m = 0; m < 512; m++) WIN[m] = LINE_MASKS.some((l) => (m & l) === l) ? 1 : 0;

const popcount = (m) => { let n = 0; while (m) { m &= m - 1; n++; } return n; };

// For every way a small board can look (X's squares, O's squares), worked out once:
//   PX / PO      rough chance X / O ends up winning it
//   CAN_X/CAN_O  X / O can win it with one more move there
const PX = new Float32Array(1 << 18);
const PO = new Float32Array(1 << 18);
const CAN_X = new Uint8Array(1 << 18);
const CAN_O = new Uint8Array(1 << 18);
for (let x = 0; x < 512; x++) {
  for (let o = 0; o < 512; o++) {
    if (x & o) continue;
    const i = (x << 9) | o;
    let sx = 0;
    let so = 0;
    for (const l of LINE_MASKS) {
      const a = popcount(x & l);
      const b = popcount(o & l);
      if (b === 0) sx += a === 2 ? 6 : a === 1 ? 1.5 : 0.3;
      if (a === 0) so += b === 2 ? 6 : b === 1 ? 1.5 : 0.3;
    }
    if (sx + so > 0) {
      PX[i] = (0.8 * sx) / (sx + so);
      PO[i] = (0.8 * so) / (sx + so);
    }
    const empty = FULL & ~(x | o);
    for (let c = 0; c < 9; c++) {
      if (!(empty & (1 << c))) continue;
      if (WIN[x | (1 << c)]) CAN_X[i] = 1;
      if (WIN[o | (1 << c)]) CAN_O[i] = 1;
    }
  }
}

// How much each small board matters by itself (the middle one is in four lines, corners in three).
const BOARD_WEIGHT = [1.2, 1, 1.2, 1, 1.5, 1, 1.2, 1, 1.2];

const WIN_SCORE = 100000;
const MATE_ZONE = WIN_SCORE - 1000; // scores beyond this mean someone can force a win
const INF = 1e9;

// ---------- the position being looked at (one at a time) ----------

const MAX_PLY = 96;
const X = new Uint16Array(9); // squares X has in each small board
const O = new Uint16Array(9);
const BW = new Uint8Array(9); // each small board: 0 still open, 1 won by X, 2 won by O, 3 full
let bigX = 0;   // boards X has won
let bigO = 0;
let bigDone = 0; // boards that are won or full
let next = -1;   // the board the player to move must play in, or -1 for any
let turn = 1;    // 1 = X, 2 = O
let over = 0;    // 0 still going, 1 X won, 2 O won, 3 draw
let ply = 0;
let hash = 0;

const uMove = new Int8Array(MAX_PLY);
const uNext = new Int8Array(MAX_PLY);
const uOver = new Uint8Array(MAX_PLY);
const uHash = new Int32Array(MAX_PLY);

// Random numbers for recognising positions seen before (a "transposition table").
let seed = 0x2545f491;
const rand32 = () => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return seed | 0; };
const Z = Int32Array.from({ length: 162 }, rand32);
const ZN = Int32Array.from({ length: 10 }, rand32);
const ZT = rand32();

function reset() {
  X.fill(0); O.fill(0); BW.fill(0);
  bigX = bigO = bigDone = 0;
  next = -1; turn = 1; over = 0; ply = 0;
  hash = ZN[0];
}

function make(m) {
  const b = (m / 9) | 0;
  const c = m - b * 9;
  uMove[ply] = m; uNext[ply] = next; uOver[ply] = over; uHash[ply] = hash;
  const bit = 1 << c;
  let mine;
  if (turn === 1) { X[b] |= bit; mine = X[b]; } else { O[b] |= bit; mine = O[b]; }
  hash ^= Z[(turn - 1) * 81 + m] ^ ZN[next + 1];
  if (WIN[mine]) {
    BW[b] = turn;
    bigDone |= 1 << b;
    if (turn === 1) { bigX |= 1 << b; if (WIN[bigX]) over = 1; } else { bigO |= 1 << b; if (WIN[bigO]) over = 2; }
  } else if ((X[b] | O[b]) === FULL) {
    BW[b] = 3;
    bigDone |= 1 << b;
  }
  if (!over && bigDone === FULL) over = 3;
  next = over || BW[c] ? -1 : c;
  hash ^= ZN[next + 1] ^ ZT;
  turn ^= 3;
  ply++;
}

function unmake() {
  ply--;
  turn ^= 3;
  const m = uMove[ply];
  const b = (m / 9) | 0;
  const bit = 1 << (m - b * 9);
  if (turn === 1) X[b] &= ~bit; else O[b] &= ~bit;
  if (BW[b]) { // this move decided that board: open it again
    BW[b] = 0;
    bigX &= ~(1 << b); bigO &= ~(1 << b); bigDone &= ~(1 << b);
  }
  next = uNext[ply]; over = uOver[ply]; hash = uHash[ply];
}

// The legal moves (board * 9 + square) into `out` from `at`; returns how many.
function genMoves(out, at) {
  let n = at;
  if (over) return 0;
  if (next >= 0) {
    let empty = FULL & ~(X[next] | O[next]);
    while (empty) { const c = 31 - Math.clz32(empty & -empty); out[n++] = next * 9 + c; empty &= empty - 1; }
  } else {
    for (let b = 0; b < 9; b++) {
      if (BW[b]) continue;
      let empty = FULL & ~(X[b] | O[b]);
      while (empty) { const c = 31 - Math.clz32(empty & -empty); out[n++] = b * 9 + c; empty &= empty - 1; }
    }
  }
  return n - at;
}

// Set up the position after these moves ({ board, cell } each). Returns false if one is illegal.
function setMoves(moves) {
  reset();
  const buf = new Int8Array(81);
  for (const { board, cell } of moves) {
    const m = board * 9 + cell;
    const n = genMoves(buf, 0);
    let ok = false;
    for (let i = 0; i < n; i++) if (buf[i] === m) ok = true;
    if (!ok) return false;
    make(m);
  }
  ply = 0; // searches count from here
  return true;
}

// ---------- judging a position ----------

const P = new Float64Array(9);
const Q = new Float64Array(9);

// How good the position is for X (negative: good for O), without looking ahead.
function evaluate() {
  for (let b = 0; b < 9; b++) {
    const w = BW[b];
    if (w === 1) { P[b] = 1; Q[b] = 0; } else if (w === 2) { P[b] = 0; Q[b] = 1; } else if (w === 3) { P[b] = 0; Q[b] = 0; } else {
      const i = (X[b] << 9) | O[b];
      P[b] = PX[i]; Q[b] = PO[i];
    }
  }
  let lines = 0;
  for (let l = 0; l < 8; l++) {
    const [a, b, c] = LINES[l];
    lines += P[a] * P[b] * P[c] - Q[a] * Q[b] * Q[c];
  }
  let boards = 0;
  for (let b = 0; b < 9; b++) boards += BOARD_WEIGHT[b] * (P[b] - Q[b]);
  let s = 120 * lines + 12 * boards;
  // Being the one to move is worth a little, and being free to play anywhere more.
  const tempo = next < 0 ? 10 : 3;
  s += turn === 1 ? tempo : -tempo;
  return s;
}

// ---------- looking ahead ----------

const TT_BITS = 19;
const TT_SIZE = 1 << TT_BITS;
const TT_MASK = TT_SIZE - 1;
const ttKey = new Int32Array(TT_SIZE);
const ttDepth = new Int8Array(TT_SIZE).fill(-1);
const ttFlag = new Uint8Array(TT_SIZE); // 0 exact, 1 at least, 2 at most
const ttScore = new Float32Array(TT_SIZE);
const ttMove = new Int8Array(TT_SIZE).fill(-1);

const moveBuf = new Int8Array(MAX_PLY * 81);
const orderBuf = new Float32Array(MAX_PLY * 81);
const killers = new Int8Array(MAX_PLY * 2).fill(-1);
const history = new Float32Array(81);

let nodes = 0;
let deadline = Infinity;
let aborted = false;
const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

function clearTables() {
  ttDepth.fill(-1);
  killers.fill(-1);
  history.fill(0);
}

// A quick guess at how promising a move is, so the best-looking ones are tried first.
function orderScore(m, best) {
  if (m === best) return 1e7;
  const b = (m / 9) | 0;
  const c = m - b * 9;
  const bit = 1 << c;
  const mine = turn === 1 ? X[b] : O[b];
  const theirs = turn === 1 ? O[b] : X[b];
  let s = history[m];
  if (m === killers[ply * 2] || m === killers[ply * 2 + 1]) s += 5000;
  const winsBoard = WIN[mine | bit];
  if (winsBoard) {
    s += 2000;
    if (WIN[(turn === 1 ? bigX : bigO) | (1 << b)]) return 1e6; // wins the game
  }
  if (WIN[theirs | bit]) s += 800; // stops them winning this board
  // Where it sends the opponent.
  let destOpen;
  let dx; let dy;
  if (c === b) {
    destOpen = !winsBoard && ((X[b] | O[b] | bit) !== FULL);
    dx = turn === 1 ? X[b] | bit : X[b];
    dy = turn === 2 ? O[b] | bit : O[b];
  } else {
    destOpen = BW[c] === 0;
    dx = X[c]; dy = O[c];
  }
  if (!destOpen) s -= 600; // they can play anywhere
  else if (turn === 1 ? CAN_O[(dx << 9) | dy] : CAN_X[(dx << 9) | dy]) s -= 900; // they can win it
  return s;
}

function orderMoves(at, n, best) {
  for (let i = 0; i < n; i++) orderBuf[at + i] = orderScore(moveBuf[at + i], best);
  for (let i = 1; i < n; i++) { // insertion sort, best first
    const m = moveBuf[at + i];
    const s = orderBuf[at + i];
    let j = i - 1;
    while (j >= 0 && orderBuf[at + j] < s) { moveBuf[at + j + 1] = moveBuf[at + j]; orderBuf[at + j + 1] = orderBuf[at + j]; j--; }
    moveBuf[at + j + 1] = m; orderBuf[at + j + 1] = s;
  }
}

// The score of the position for the player to move, looking `depth` moves ahead.
function search(depth, alpha, beta) {
  if (over) return over === 3 ? 0 : -(WIN_SCORE - ply); // the player who just moved won
  if (depth <= 0) return turn === 1 ? evaluate() : -evaluate();
  if ((++nodes & 1023) === 0 && now() > deadline) aborted = true;
  if (aborted) return 0;

  const slot = hash & TT_MASK;
  let best = -1;
  if (ttKey[slot] === hash && ttDepth[slot] >= 0) {
    best = ttMove[slot];
    if (ttDepth[slot] >= depth) {
      let s = ttScore[slot];
      if (s > MATE_ZONE) s -= ply; else if (s < -MATE_ZONE) s += ply;
      const f = ttFlag[slot];
      if (f === 0) return s;
      if (f === 1 && s >= beta) return s;
      if (f === 2 && s <= alpha) return s;
    }
  }

  const at = ply * 81;
  const n = genMoves(moveBuf, at);
  orderMoves(at, n, best);
  const alpha0 = alpha;
  let bestScore = -INF;
  let bestMove = -1;
  for (let i = 0; i < n; i++) {
    const m = moveBuf[at + i];
    make(m);
    const s = -search(depth - 1, -beta, -alpha);
    unmake();
    if (aborted) return 0;
    if (s > bestScore) { bestScore = s; bestMove = m; }
    if (s > alpha) alpha = s;
    if (alpha >= beta) {
      if (m !== killers[ply * 2]) { killers[ply * 2 + 1] = killers[ply * 2]; killers[ply * 2] = m; }
      history[m] += depth * depth;
      break;
    }
  }

  let stored = bestScore;
  if (stored > MATE_ZONE) stored += ply; else if (stored < -MATE_ZONE) stored -= ply;
  ttKey[slot] = hash;
  ttDepth[slot] = depth;
  ttScore[slot] = stored;
  ttMove[slot] = bestMove;
  ttFlag[slot] = bestScore <= alpha0 ? 2 : bestScore >= beta ? 1 : 0;
  return bestScore;
}

// Every legal move with its score for the player to move, looking `minDepth` moves ahead, then
// deeper while time allows (up to maxDepth). Returns [{ m, s }], best first, and the depth reached.
function scoreAllMoves({ minDepth = 3, maxDepth = 8, timeMs = 150 } = {}) {
  const roots = new Int8Array(81);
  const n = genMoves(roots, 0);
  let scored = Array.from(roots.slice(0, n), (m) => ({ m, s: 0 }));
  const start = now();
  let reached = 0;
  for (let d = 1; d <= maxDepth; d++) {
    deadline = d <= minDepth ? Infinity : start + timeMs;
    aborted = false;
    const round = [];
    for (const { m } of scored) {
      make(m);
      const s = -search(d - 1, -INF, INF);
      unmake();
      if (aborted) break;
      round.push({ m, s });
    }
    if (aborted) break;
    scored = round.sort((a, b) => b.s - a.s);
    reached = d;
    if (Math.abs(scored[0].s) > MATE_ZONE && d >= minDepth) break; // a forced win (or loss) found
    if (now() - start > timeMs * 0.45 && d >= minDepth) break; // the next depth won't finish in time
  }
  deadline = Infinity;
  aborted = false;
  return { scored, depth: reached };
}

// The single best move, looking as deep as `timeMs` allows (iterative deepening).
function bestMoveTimed(timeMs, maxDepth = 30) {
  const roots = new Int8Array(81);
  const n = genMoves(roots, 0);
  if (n === 1) return { m: roots[0], s: 0, depth: 0 };
  let order = Array.from(roots.slice(0, n));
  let best = { m: order[0], s: 0, depth: 0 };
  const start = now();
  for (let d = 1; d <= maxDepth; d++) {
    deadline = d <= 2 ? Infinity : start + timeMs;
    aborted = false;
    let alpha = -INF;
    let bestHere = -1;
    const scores = new Map();
    for (const m of order) {
      make(m);
      const s = -search(d - 1, -INF, -alpha);
      unmake();
      if (aborted) break;
      scores.set(m, s);
      if (s > alpha) { alpha = s; bestHere = m; }
    }
    // Stopped part-way: the moves that were finished still count (the previous best goes first).
    if (bestHere >= 0) best = { m: bestHere, s: alpha, depth: d };
    if (aborted) break;
    order = [bestHere, ...order.filter((m) => m !== bestHere)];
    if (Math.abs(alpha) > MATE_ZONE) break;
    if (now() - start > timeMs * 0.4) break;
  }
  deadline = Infinity;
  aborted = false;
  return best;
}

// ---------- the computer player ----------

export const LEVELS = ['novice', 'intermediate', 'expert'];

const toMove = (m) => ({ board: (m / 9) | 0, cell: m % 9 });

function pickWeighted(items, weight) {
  const w = items.map(weight);
  const total = w.reduce((a, b) => a + b, 0);
  let r = Math.random() * total;
  for (let i = 0; i < items.length; i++) { r -= w[i]; if (r <= 0) return items[i]; }
  return items[items.length - 1];
}

// The computer's move after `moves`, playing at `level`:
//   novice        looks one move ahead and picks loosely: takes a win of the game when it sees
//                 one, but often misses your plans
//   intermediate  looks three moves ahead and usually picks one of its best moves
//   expert        looks as deep as it can in about a second and a half, always the best it finds
// timeMs: how long the expert may think.
export function chooseMove(moves, level, { timeMs = 1500 } = {}) {
  if (!setMoves(moves) || over) return null;
  clearTables();
  const roots = new Int8Array(81);
  const n = genMoves(roots, 0);
  if (n === 1) return toMove(roots[0]);

  if (level === 'novice') {
    const { scored } = scoreAllMoves({ minDepth: 1, maxDepth: 1, timeMs: 0 });
    if (scored[0].s > MATE_ZONE) return toMove(scored[0].m); // a win of the game: take it
    if (Math.random() < 0.25) return toMove(scored[(Math.random() * scored.length) | 0].m);
    const top = scored[0].s;
    return toMove(pickWeighted(scored, ({ s }) => Math.exp((s - top) / 45)).m);
  }

  if (level === 'intermediate') {
    const { scored } = scoreAllMoves({ minDepth: 3, maxDepth: 3, timeMs: 0 });
    const top = scored[0].s;
    if (top > MATE_ZONE) return toMove(scored[0].m);
    const margin = Math.random() < 0.15 ? 45 : 12;
    const good = scored.filter(({ s }) => s >= top - margin);
    return toMove(good[(Math.random() * good.length) | 0].m);
  }

  // Expert. In the first two moves, any of the near-best openings, so games don't all start alike.
  if (moves.length < 2) {
    const { scored } = scoreAllMoves({ minDepth: 3, maxDepth: 3, timeMs: 0 });
    const good = scored.filter(({ s }) => s >= scored[0].s - 4);
    return toMove(good[(Math.random() * good.length) | 0].m);
  }
  return toMove(bestMoveTimed(timeMs).m);
}

// ---------- the move review ----------

// How likely the player to move is to win, from a score: 0 to 1.
const S_SCALE = 45;
export function winChance(s) {
  if (s > MATE_ZONE) return 1;
  if (s < -MATE_ZONE) return 0;
  return 1 / (1 + Math.exp(-s / S_SCALE));
}

// Facts about a move in the current position, for explaining it.
//   winsGame, winsBoard   it wins the game / the small board it's in
//   blocks                the opponent could have won this small board on this square
//   threat                it makes two in a row on its small board, with the third square free
//   sendsTo               the board the opponent must play in next, or null: anywhere (free)
//   givesBoard            a board the opponent can then win straight away (where they're sent,
//                         or anywhere if they're free), or null
//   givesGame             a board where the opponent can then win the whole game, or null
function moveFacts(m) {
  const b = (m / 9) | 0;
  const c = m - b * 9;
  const bit = 1 << c;
  const me = turn;
  const mineBefore = me === 1 ? X[b] : O[b];
  const theirsBefore = me === 1 ? O[b] : X[b];
  const facts = {
    winsGame: false,
    winsBoard: Boolean(WIN[mineBefore | bit]),
    blocks: Boolean(WIN[theirsBefore | bit]),
    threat: false,
    sendsTo: null,
    givesBoard: null,
    givesGame: null,
  };
  make(m);
  facts.winsGame = over === me;
  if (!over) {
    const mine = me === 1 ? X[b] : O[b];
    const theirs = me === 1 ? O[b] : X[b];
    if (!BW[b]) {
      for (const l of LINE_MASKS) if (popcount(mine & l) === 2 && !(theirs & l)) facts.threat = true;
    }
    facts.sendsTo = next >= 0 ? next : null;
    // What the opponent can do now.
    const replies = new Int8Array(81);
    const n = genMoves(replies, 0);
    for (let i = 0; i < n; i++) {
      const r = replies[i];
      const rb = (r / 9) | 0;
      const theirMask = turn === 1 ? X[rb] : O[rb];
      if (!WIN[theirMask | (1 << (r - rb * 9))]) continue;
      if (facts.givesBoard === null) facts.givesBoard = rb;
      if (WIN[(turn === 1 ? bigX : bigO) | (1 << rb)]) { facts.givesGame = rb; break; }
    }
  }
  unmake();
  return facts;
}

// Grades, from the drop in the mover's chance of winning compared with the best move.
export const GRADES = ['best', 'excellent', 'good', 'inaccuracy', 'mistake', 'blunder', 'forced'];
function gradeFor(loss) {
  if (loss < 0.005) return 'best';
  if (loss < 0.035) return 'excellent';
  if (loss < 0.08) return 'good';
  if (loss < 0.15) return 'inaccuracy';
  if (loss < 0.3) return 'mistake';
  return 'blunder';
}

const pause = () => new Promise((r) => setTimeout(r, 0));

// Looks at every move of a game. For each: who played it, its grade, the best move (if the move
// played wasn't it), the mover's chance of winning before (with the best move) and after, and
// facts for explaining it. Calls onMove(index, result) as each is done; stops early (returning
// null) if stopped() becomes true. timeMs: thinking time per move.
export async function analyseGame(moves, { timeMs = 120, onMove = () => {}, stopped = () => false } = {}) {
  const out = [];
  for (let i = 0; i < moves.length; i++) {
    if (stopped()) return null;
    await pause(); // lets "stop" messages in, and keeps the page responsive if run on it
    if (stopped()) return null;
    if (!setMoves(moves.slice(0, i))) break;
    const player = turn === 1 ? 'X' : 'O';
    const played = moves[i].board * 9 + moves[i].cell;
    const roots = new Int8Array(81);
    const n = genMoves(roots, 0);
    let result;
    if (n === 1) {
      result = { player, board: moves[i].board, cell: moves[i].cell, grade: 'forced', loss: 0, before: null, after: null, best: null, facts: moveFacts(played), bestFacts: null };
    } else {
      clearTables();
      const { scored, depth } = scoreAllMoves({ minDepth: n > 40 ? 2 : 3, maxDepth: 9, timeMs });
      const best = scored[0];
      const mine = scored.find((x) => x.m === played) || { s: -INF };
      const before = winChance(best.s);
      const after = winChance(mine.s);
      const loss = Math.max(0, before - after);
      const isBest = mine.m === best.m || mine.s >= best.s - 0.5;
      const facts = moveFacts(played);
      const bestFacts = isBest ? null : moveFacts(best.m);
      let grade = isBest ? 'best' : gradeFor(loss);
      // Some moves are bad whatever the odds already were: letting the opponent win the game
      // straight away, letting them force a win, or not taking a win of the game.
      const order = (g) => GRADES.indexOf(g);
      const atLeast = (g) => { if (order(grade) < order(g)) grade = g; };
      if (!isBest) {
        if (facts.givesGame !== null && bestFacts.givesGame === null) atLeast('blunder');
        else if (mine.s < -MATE_ZONE && best.s >= -MATE_ZONE) atLeast('mistake');
        if (bestFacts.winsGame) atLeast('blunder');
        else if (best.s > MATE_ZONE && mine.s <= MATE_ZONE) atLeast('mistake');
      }
      result = {
        player,
        board: moves[i].board,
        cell: moves[i].cell,
        grade,
        loss,
        before,
        after,
        depth,
        best: isBest ? null : toMove(best.m),
        facts,
        bestFacts,
        // The best move leads to a forced win / every move loses.
        forcedWin: best.s > MATE_ZONE,
        lost: best.s < -MATE_ZONE,
        allowsForcedLoss: mine.s < -MATE_ZONE && best.s >= -MATE_ZONE,
      };
    }
    out.push(result);
    onMove(i, result);
  }
  return out;
}
