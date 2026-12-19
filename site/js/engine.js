// The computer player and the move review: a small game engine for Ultimate Tic Tac Toe.
//
// It plays the same rules as js/game.js, but keeps the board in a compact form so it can look
// at hundreds of thousands of positions a second. It's used in two ways:
//   chooseMove(moves, level)         the computer's next move, at one of three skill levels
//   analysePosition(moves, index)    for one move of a finished game: how good it was, what the
//                                    best move was, what would likely follow, and facts that
//                                    explain why (js/review.js turns those into sentences)
// It has no access to the page. js/engine-worker.js runs it in the background, and js/coach.js
// is how the page talks to it.
//
// How it judges a position: each small board gets a rough chance of being won by X and by O,
// from the lines each side can still make there. Those chances are multiplied along each line
// of the big board (three boards in a row), so boards that line up with ones you've already won
// count for more. It then looks a number of moves ahead (each side picking its best reply) and
// keeps the score of the best line it finds. That's how the computer player chooses its moves.
//
// The review looks further: from each position it plays thousands of quick games to the end
// (a "Monte Carlo tree search", below), which shows how each move really tends to work out, many
// moves later, rather than how it looks a few moves ahead.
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

// ---------- playing games out to the end (Monte Carlo tree search) ----------
//
// The second way of judging a position, and the one the review relies on: from the position, play
// thousands of quick games to the very end, and count how often each side wins. The games aren't
// played blindly: a tree of the most promising moves grows as it goes (each side keeps trying the
// moves that have worked best for it, and now and then the others), so the counts settle on what
// happens with good play from both sides. Inside the quick games, each side always takes a win of
// the whole game when it has one, and usually takes a small board it can win.
//
// The tree lives in plain number arrays. Each node is a position reached by a move; its "wins" are
// counted for the player who made that move (a draw counts as half a win).

const NODE_MAX = 600000;
let tFirst = null; // first child (index), or 0 if not expanded yet
let tCount = null; // number of children
let tMove = null;  // the move that leads here (board * 9 + square)
let tVisits = null;
let tWins = null;
let tProven = null; // 1: a forced win for the player who made the move; 2: a forced loss; 0 unknown
let tSize = 0;

function treeArrays() {
  if (tFirst) return;
  tFirst = new Int32Array(NODE_MAX);
  tCount = new Uint8Array(NODE_MAX);
  tMove = new Int8Array(NODE_MAX);
  tVisits = new Float32Array(NODE_MAX);
  tWins = new Float32Array(NODE_MAX);
  tProven = new Uint8Array(NODE_MAX);
}

// A copy of the position for the quick games, so they don't disturb the real one.
const qX = new Uint16Array(9);
const qO = new Uint16Array(9);
const qBW = new Uint8Array(9);

// Fast random numbers for the quick games.
let rngState = (Math.random() * 0xffffffff) >>> 0 || 1;
function rnd(n) { // 0 .. n-1
  rngState ^= rngState << 13; rngState ^= rngState >>> 17; rngState ^= rngState << 5;
  return ((rngState >>> 0) % n);
}

const nthBit = (mask, n) => { while (n--) mask &= mask - 1; return 31 - Math.clz32(mask & -mask); };

// Play the current position out to the end with quick, mostly random moves. Returns who won:
// 1 X, 2 O, 3 draw.
const TAKE_BOARD = 0.75; // how often a quick game takes a small board it can win
const SAFE_SEND = 0.8;   // how often it avoids sending the opponent to a board they can win
function playout() {
  if (over) return over;
  for (let b = 0; b < 9; b++) { qX[b] = X[b]; qO[b] = O[b]; qBW[b] = BW[b]; }
  let bx = bigX; let bo = bigO; let done = bigDone; let nb = next; let t = turn;
  for (;;) {
    const myBig = t === 1 ? bx : bo;
    let b = -1; let c = -1;
    if (nb >= 0) {
      const mine = t === 1 ? qX[nb] : qO[nb];
      const empty = FULL & ~(qX[nb] | qO[nb]);
      const i = (qX[nb] << 9) | qO[nb];
      if (t === 1 ? CAN_X[i] : CAN_O[i]) {
        if (WIN[myBig | (1 << nb)] || rnd(100) < TAKE_BOARD * 100) {
          let e = empty;
          while (e) { const cc = 31 - Math.clz32(e & -e); if (WIN[mine | (1 << cc)]) { c = cc; break; } e &= e - 1; }
        }
      }
      b = nb;
      if (c < 0 && SAFE_SEND && rnd(100) < SAFE_SEND * 100) {
        // Prefer a square that doesn't send the opponent to a board they can win straight away
        // (or to a finished board, which lets them play anywhere).
        let danger = 0;
        for (let k = 0; k < 9; k++) {
          if (qBW[k]) { danger |= 1 << k; continue; }
          const j = (qX[k] << 9) | qO[k];
          if (t === 1 ? CAN_O[j] : CAN_X[j]) danger |= 1 << k;
        }
        const safe = empty & ~danger;
        if (safe) c = nthBit(safe, rnd(popcount(safe)));
      }
      if (c < 0) c = nthBit(empty, rnd(popcount(empty)));
    } else {
      // Free to play anywhere: a board that wins the game if there is one, else any square.
      let total = 0;
      for (let k = 0; k < 9; k++) {
        if (qBW[k]) continue;
        const i = (qX[k] << 9) | qO[k];
        if ((t === 1 ? CAN_X[i] : CAN_O[i]) && WIN[myBig | (1 << k)]) {
          const mine = t === 1 ? qX[k] : qO[k];
          let e = FULL & ~(qX[k] | qO[k]);
          while (e) { const cc = 31 - Math.clz32(e & -e); if (WIN[mine | (1 << cc)]) { b = k; c = cc; break; } e &= e - 1; }
          if (b >= 0) break;
        }
        total += popcount(FULL & ~(qX[k] | qO[k]));
      }
      if (b < 0) {
        let r = rnd(total);
        for (let k = 0; k < 9; k++) {
          if (qBW[k]) continue;
          const e = FULL & ~(qX[k] | qO[k]);
          const n = popcount(e);
          if (r < n) { b = k; c = nthBit(e, r); break; }
          r -= n;
        }
      }
    }
    // Make the move.
    const bit = 1 << c;
    let mine;
    if (t === 1) { qX[b] |= bit; mine = qX[b]; } else { qO[b] |= bit; mine = qO[b]; }
    if (WIN[mine]) {
      qBW[b] = t; done |= 1 << b;
      if (t === 1) { bx |= 1 << b; if (WIN[bx]) return 1; } else { bo |= 1 << b; if (WIN[bo]) return 2; }
    } else if ((qX[b] | qO[b]) === FULL) {
      qBW[b] = 3; done |= 1 << b;
    }
    if (done === FULL) return 3;
    nb = qBW[c] ? -1 : c;
    t ^= 3;
  }
}

const toMove = (m) => ({ board: (m / 9) | 0, cell: m % 9 });

const pathNodes = new Int32Array(MAX_PLY + 2);

function newNode(move) {
  const n = tSize++;
  tFirst[n] = 0; tCount[n] = 0; tMove[n] = move; tVisits[n] = 0; tWins[n] = 0; tProven[n] = 0;
  return n;
}

// Give node `n` (the current position) its children, one per legal move.
const expandBuf = new Int8Array(81);
function expand(n) {
  const k = genMoves(expandBuf, 0);
  if (!k || tSize + k >= NODE_MAX) return false;
  tFirst[n] = tSize;
  tCount[n] = k;
  for (let i = 0; i < k; i++) newNode(expandBuf[i]);
  return true;
}

// One round: walk down the tree to a leaf, grow it, play a quick game, and record the result
// along the way. forceChild: at the top, always go this way (used to study one particular move).
const UCT_C = 0.9; // how much each side keeps trying moves that haven't worked well so far
function mctsRound(forceChild = -1) {
  let n = 0;
  let depth = 0;
  pathNodes[0] = 0;
  const rootTurn = turn;
  let result = 0;
  for (;;) {
    if (over) { result = over; break; }
    if (!tCount[n]) {
      if (tVisits[n] > 0 || n === 0) {
        if (!expand(n)) { result = playout(); break; }
      } else { result = playout(); break; }
    }
    // Pick a child: a proven win straight away; otherwise the best by the UCT formula.
    const first = tFirst[n];
    const count = tCount[n];
    let best = -1;
    if (depth === 0 && forceChild >= 0) best = forceChild;
    else {
      let bestU = -Infinity;
      const logN = Math.log(tVisits[n] + 1);
      for (let c = first; c < first + count; c++) {
        const pv = tProven[c];
        if (pv === 1) { best = c; break; }
        if (pv === 2) continue;
        const v = tVisits[c];
        const u = v === 0 ? 1e6 + rnd(1024) : tWins[c] / v + UCT_C * Math.sqrt(logN / v);
        if (u > bestU) { bestU = u; best = c; }
      }
      if (best < 0) best = first; // every move loses: any will do
    }
    make(tMove[best]);
    n = best;
    pathNodes[++depth] = n;
    if (over) {
      // A move that ends the game: its result is certain.
      if (over === 3) tProven[n] = 0; else tProven[n] = 1;
      result = over;
      break;
    }
  }
  // Record the result for every node on the way, from the point of view of whoever moved into it.
  for (let d = depth; d >= 1; d--) {
    const nd = pathNodes[d];
    const mover = (d % 2 === 1) ? rootTurn : (rootTurn ^ 3);
    tVisits[nd] += 1;
    tWins[nd] += result === 3 ? 0.5 : result === mover ? 1 : 0;
    // Forced results travel up: if the opponent has a winning reply, this move loses; if every
    // reply loses for them, this move wins.
    if (!tProven[nd] && tCount[nd]) {
      const f = tFirst[nd]; const k = tCount[nd];
      let allLose = true;
      for (let c = f; c < f + k; c++) {
        if (tProven[c] === 1) { tProven[nd] = 2; allLose = false; break; }
        if (tProven[c] !== 2) allLose = false;
      }
      if (allLose) tProven[nd] = 1;
    }
    unmake();
  }
  tVisits[0] += 1;
  return result;
}

// Grow a fresh tree from the current position for `timeMs` (at least `minRounds` rounds).
// Grow a fresh tree from the current position: `maxRounds` rounds, or as many as fit in `timeMs`
// if that comes first (at least `minRounds`). The random numbers start from the position itself,
// so the same position gets the same answer every time (when it isn't cut short by the time).
function mctsSearch(timeMs, minRounds = 200, maxRounds = Infinity) {
  treeArrays();
  tSize = 0;
  newNode(-1);
  rngState = ((hash ^ 0x5bd1e995) >>> 0) || 1;
  const start = now();
  let rounds = 0;
  while (rounds < minRounds || (rounds < maxRounds && ((rounds & 63) || now() - start < timeMs))) {
    mctsRound();
    rounds++;
  }
  return rounds;
}

// Spend more time on one particular move at the top of the tree (so its result is reliable).
function mctsStudy(child, rounds) {
  for (let i = 0; i < rounds; i++) mctsRound(child);
}

// The top moves of the tree: [{ m, visits, value, proven }], value = how often the player to move
// wins after that move (0 to 1), proven: 1 forced win, 2 forced loss.
function mctsChildren(n = 0) {
  const out = [];
  const f = tFirst[n];
  for (let c = f; c < f + tCount[n]; c++) {
    const v = tVisits[c];
    let value = v ? tWins[c] / v : 0.5;
    if (tProven[c] === 1) value = 1; else if (tProven[c] === 2) value = 0;
    out.push({ node: c, m: tMove[c], visits: v, value, proven: tProven[c] });
  }
  return out;
}

// The likely continuation from a node: the most-studied reply at each step.
function mctsLine(n, maxLen = 4, minVisits = 20) {
  const line = [];
  while (line.length < maxLen && tCount[n]) {
    const f = tFirst[n];
    let best = -1;
    for (let c = f; c < f + tCount[n]; c++) {
      if (tProven[c] === 1) { best = c; break; }
      if (best < 0 || tVisits[c] > tVisits[best]) best = c;
    }
    if (best < 0 || (tVisits[best] < minVisits && tProven[best] !== 1)) break;
    line.push(tMove[best]);
    n = best;
  }
  return line;
}

// ---------- the computer player ----------

export const LEVELS = ['novice', 'intermediate', 'expert'];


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

// Can `side` (1 X, 2 O) still make three in a row on small board b?
function canStillWin(b, side) {
  if (BW[b]) return false;
  const theirs = side === 1 ? O[b] : X[b];
  for (const l of LINE_MASKS) if (!(theirs & l)) return true;
  return false;
}

// Does small board b still matter to `side` on the big board: is it part of a line of boards that
// side could still complete (none of them won by the other side or full)?
function boardMatters(b, side) {
  const theirs = side === 1 ? bigO : bigX;
  const full = bigDone & ~(bigX | bigO);
  for (const l of LINE_MASKS) {
    if (!(l & (1 << b))) continue;
    if (!(l & (theirs | full))) return true;
  }
  return false;
}

// The boards `side` has two of in a line, with the third still open: { line: [a, b, c], open }.
function bigThreats(side) {
  const mine = side === 1 ? bigX : bigO;
  const out = [];
  for (let i = 0; i < 8; i++) {
    const l = LINE_MASKS[i];
    if (popcount(mine & l) !== 2) continue;
    const rest = l & ~mine;
    const k = 31 - Math.clz32(rest);
    if (!BW[k]) out.push({ line: LINES[i], open: k });
  }
  return out;
}

// Facts about a move in the current position, for explaining it.
//   winsGame, winsBoard   it wins the game / the small board it's in
//   drawsBoard            it fills its small board with nobody winning it
//   blocks                the opponent could have won this small board on this square
//   threat                it makes two in a row on its small board, with the third square free
//   deadBoard             nobody could win its small board any more (before the move)
//   bigThreat             (winning the board) it now has two boards in a line, with the third
//                         open: the board that would win the game, or null
//   bigBlock              (winning or filling the board) it stops the opponent's line of two
//                         boards: the line, or null
//   sendsTo               the board the opponent must play in next, or null: anywhere (free)
//   sentDead              the opponent can't make three in a row in the board they're sent to
//   sentUseless           the board they're sent to can't help them on the big board any more
//   sentToThreat          the mover has two in a row, with the third square free, in the board
//                         the opponent is sent to (so they'll likely have to block it)
//   givesBoard            a board the opponent can then win straight away (where they're sent,
//                         or anywhere if they're free), or null; givesCell: the square
//   givesMatters          that board still matters to them on the big board
//   givesGame             a board where the opponent can then win the whole game, or null
function moveFacts(m) {
  const b = (m / 9) | 0;
  const c = m - b * 9;
  const bit = 1 << c;
  const me = turn;
  const opp = me ^ 3;
  const mineBefore = me === 1 ? X[b] : O[b];
  const theirsBefore = me === 1 ? O[b] : X[b];
  const oppThreatsBefore = bigThreats(opp);
  const facts = {
    board: b,
    cell: c,
    winsGame: false,
    winsBoard: Boolean(WIN[mineBefore | bit]),
    drawsBoard: false,
    blocks: Boolean(WIN[theirsBefore | bit]),
    threat: false,
    deadBoard: !canStillWin(b, 1) && !canStillWin(b, 2),
    bigThreat: null,
    bigBlock: null,
    sendsTo: null,
    sentDead: false,
    sentUseless: false,
    sentToThreat: false,
    givesBoard: null,
    givesCell: null,
    givesMatters: false,
    givesGame: null,
  };
  make(m);
  facts.winsGame = over === me;
  facts.drawsBoard = BW[b] === 3;
  if (BW[b] && !facts.winsGame) {
    if (BW[b] === me) {
      const t = bigThreats(me).find((x) => x.line.includes(b));
      if (t) facts.bigThreat = t.open;
    }
    const blocked = oppThreatsBefore.find((x) => x.open === b);
    if (blocked) facts.bigBlock = blocked.line;
  }
  if (!over) {
    const mine = me === 1 ? X[b] : O[b];
    const theirs = me === 1 ? O[b] : X[b];
    if (!BW[b]) {
      for (const l of LINE_MASKS) if (popcount(mine & l) === 2 && !(theirs & l)) facts.threat = true;
    }
    facts.sendsTo = next >= 0 ? next : null;
    if (next >= 0) {
      facts.sentDead = !canStillWin(next, opp);
      facts.sentUseless = !boardMatters(next, opp);
      const mineThere = me === 1 ? X[next] : O[next];
      const theirsThere = me === 1 ? O[next] : X[next];
      for (const l of LINE_MASKS) if (popcount(mineThere & l) === 2 && !(theirsThere & l)) facts.sentToThreat = true;
    }
    // What the opponent can do now.
    const replies = new Int8Array(81);
    const n = genMoves(replies, 0);
    for (let i = 0; i < n; i++) {
      const r = replies[i];
      const rb = (r / 9) | 0;
      const theirMask = turn === 1 ? X[rb] : O[rb];
      if (!WIN[theirMask | (1 << (r - rb * 9))]) continue;
      if (WIN[(turn === 1 ? bigX : bigO) | (1 << rb)]) {
        facts.givesGame = rb; facts.givesBoard = rb; facts.givesCell = r - rb * 9; facts.givesMatters = true;
        break;
      }
      // Of the boards they could win, mention one that matters to them, if any.
      if (facts.givesBoard === null || (!facts.givesMatters && boardMatters(rb, opp))) {
        facts.givesBoard = rb; facts.givesCell = r - rb * 9; facts.givesMatters = boardMatters(rb, opp);
      }
    }
  }
  unmake();
  return facts;
}

// ---------- the move review ----------

// Grades, from how much the move lowered the mover's chance of winning (0 to 1, a draw counting as
// half) compared with the best move:
//   Best         the best move, or as good as it (within the search's margin of error)
//   Excellent    gives away at most 2% · Good: at most 4.5% · Inaccuracy: at most 9% ·
//   Mistake      at most 18% · Blunder: more
//   Great        the best move, when every other move was clearly worse (finding the only good one)
//   Forced       the only legal move
// Some moves get a worse grade than their cost alone would give, because they break a rule worth
// learning: see analysePosition.
export const GRADES = ['great', 'best', 'excellent', 'good', 'inaccuracy', 'mistake', 'blunder', 'forced'];
const GRADE_LIMITS = [['best', 0.008], ['excellent', 0.02], ['good', 0.045], ['inaccuracy', 0.09], ['mistake', 0.18]];
function gradeFor(loss) {
  for (const [g, limit] of GRADE_LIMITS) if (loss <= limit) return g;
  return 'blunder';
}

// The search's raw results are a little too cautious: tested against hundreds of games played to
// the end, a position it scores 60% is really won about 63% of the time. This stretches them to
// match. Not in the first few moves, though: there the numbers are least certain, and an early
// edge matters least between people.
function calibrate(v, early) {
  if (v <= 0 || v >= 1) return v;
  const k = early ? 1 : 1.3;
  return 1 / (1 + Math.exp(-k * Math.log(v / (1 - v))));
}

// Facts about each move of a line (see moveFacts), played from the current position, keeping only
// what the review says about such moves (so reviews stay small enough to keep on the device). The
// position is left as it was.
function lineFacts(line) {
  const out = [];
  let made = 0;
  for (const m of line) {
    if (over) break;
    const f = moveFacts(m);
    out.push({ winsGame: f.winsGame, winsBoard: f.winsBoard, blocks: f.blocks, drawsBoard: f.drawsBoard, threat: f.threat, sendsTo: f.sendsTo });
    make(m);
    made++;
  }
  while (made--) unmake();
  return out;
}

// Looks hard at one move of a game: moves[index], played from the position after the moves before
// it. It plays `rounds` quick games from there (or as many as fit in timeMs, if that's less), then
// more on the moves that matter. Returns:
//   player, board, cell    who played it, and where
//   grade, loss            its grade, and how much it lowered the mover's chance of winning
//   before, after          the mover's chance of winning with the best move / after this move
//   second                 ... after the second-best move (for "Great")
//   best                   the best move, if this wasn't it ({ board, cell }), else null
//   facts, bestFacts       facts about this move and the best one (see moveFacts)
//   line, bestLine         what would likely happen next, after this move / after the best one:
//                          up to six moves [{ board, cell }], the opponent's reply first
//   lineFacts, bestLineFacts   facts about each move of those lines
//   reason                 why the grade is worse than the move's cost alone would give, or null:
//                          'gives-board' (it lets the opponent win a board that matters, when the
//                          best move didn't) or 'gives-free' (it lets them play anywhere, when the
//                          best move didn't)
//   forcedWin              the best move leads to a forced win; forcedLoss: this move allows the
//                          opponent to force a win (and the best didn't); lost: every move loses
//   rounds                 how many games were played out to judge it
export function analysePosition(moves, index, { timeMs = 1000, rounds: maxRounds = 70000, studyMin = 2500, studyShare = 0.1, studyTop = 2 } = {}) {
  if (!setMoves(moves.slice(0, index))) return null;
  const player = turn === 1 ? 'X' : 'O';
  const played = moves[index].board * 9 + moves[index].cell;
  const roots = new Int8Array(81);
  const n = genMoves(roots, 0);
  if (!Array.prototype.includes.call(roots.subarray(0, n), played)) return null;
  const facts = moveFacts(played);
  const base = { player, board: moves[index].board, cell: moves[index].cell, facts };

  // Exact results a few moves deep first (forced wins and losses), from the look-ahead search.
  clearTables();
  const exact = new Map();
  if (n > 1) {
    const depth = n <= 9 ? 6 : n <= 30 ? 4 : 3; // a fixed depth, so the answer is always the same
    const { scored } = scoreAllMoves({ minDepth: depth, maxDepth: depth, timeMs: 0 });
    for (const { m, s } of scored) if (Math.abs(s) > MATE_ZONE) exact.set(m, s > 0 ? 1 : 0);
  }

  // Then play games out to the end.
  let rounds = mctsSearch(n > 1 ? timeMs : timeMs * 0.3, 200, n > 1 ? maxRounds : maxRounds * 0.3);
  // Make sure the move played, and the best and second-best, have been studied enough to trust.
  const need = Math.max(studyMin, tVisits[0] * studyShare);
  const study = (node) => { const more = Math.ceil(need - tVisits[node]); if (more > 0) { mctsStudy(node, more); rounds += more; } };
  let kids = mctsChildren();
  study(kids.find((k) => k.m === played).node);
  kids = mctsChildren();
  const early = index < 10;
  const valueOf = (k) => (exact.has(k.m) ? exact.get(k.m) : calibrate(k.value, early));
  if (n > 1) {
    // The most-studied move, and the next, are the search's favourites.
    kids.sort((a, b) => b.visits - a.visits);
    for (const k of kids.slice(0, studyTop)) study(k.node);
    kids = mctsChildren();
  }
  // Of the moves studied enough to trust, the best is the one with the best result (a forced win
  // first; a forced loss last).
  const trusted = kids.filter((k) => k.visits >= need * 0.9 || k.m === played || exact.has(k.m));
  const rank = (a, b) => (valueOf(b) === 1) - (valueOf(a) === 1) || (valueOf(a) === 0) - (valueOf(b) === 0) || valueOf(b) - valueOf(a) || b.visits - a.visits;
  trusted.sort(rank);
  const mine = kids.find((k) => k.m === played);
  const before = valueOf(trusted[0]);
  const after = valueOf(mine);
  const loss = Math.max(0, before - after);
  // Within the margin of error of the best, the move played counts as the best. When every move
  // loses by force, they all count as the best, except handing over the game straight away when
  // another move didn't (see below).
  const lostAnyway = before === 0 && n > 1;
  const handsOver = lostAnyway && facts.givesGame !== null && trusted.some((k) => k.m !== played && moveFacts(k.m).givesGame === null);
  // But a move that lets the opponent win a board that matters doesn't get that benefit of the
  // doubt when the best move doesn't do the same.
  const givesMattering = (f) => f.givesBoard !== null && f.givesMatters;
  const closeEnough = loss <= GRADE_LIMITS[0][1] && after !== 0 && !(before === 1 && after < 1)
    && !(givesMattering(facts) && !facts.winsBoard && !givesMattering(moveFacts(trusted[0].m)));
  const isBest = trusted[0].m === played || closeEnough || (lostAnyway && !handsOver);
  const best = isBest ? mine : handsOver ? trusted.find((k) => k.m !== played && moveFacts(k.m).givesGame === null) : trusted[0];
  const secondKid = trusted.find((k) => k.m !== best.m);
  const second = secondKid ? valueOf(secondKid) : null;

  const lineFrom = (node) => mctsLine(node, 6, 25);
  const lineM = lineFrom(mine.node);
  const bestLineM = isBest ? null : lineFrom(best.node);
  const lineFactsAfter = (m, l) => {
    if (!l) return null;
    make(m);
    const f = lineFacts(l);
    unmake();
    return f;
  };
  const bestFacts = isBest ? null : moveFacts(best.m);
  const common = {
    ...base,
    line: lineM.map(toMove),
    lineFacts: lineFactsAfter(played, lineM),
    rounds,
  };

  if (n === 1) {
    return { ...common, grade: 'forced', loss: 0, before: after, after, second: null, best: null, bestFacts: null, bestLine: null, bestLineFacts: null, reason: null, forcedWin: after === 1, forcedLoss: false, lost: after === 0 };
  }

  let grade = isBest ? 'best' : gradeFor(loss);
  const order = (g) => GRADES.indexOf(g);
  const atLeast = (g) => { if (order(grade) < order(g)) { grade = g; return true; } return false; };
  const forcedLoss = after === 0 && before > 0;
  let reason = null;
  if (!isBest) {
    // Some moves are bad whatever the odds already were: letting the opponent win the game
    // straight away, missing a win of the game, letting them force a win, or missing a forced win.
    if (facts.givesGame !== null && bestFacts.givesGame === null) atLeast(lostAnyway ? 'mistake' : 'blunder');
    if (bestFacts.winsGame) atLeast('blunder');
    if (forcedLoss) atLeast('mistake');
    if (before === 1 && after < 1) atLeast('mistake');
    // And some break a rule worth learning, even when the search thinks they cost only a little:
    // letting the opponent win a small board that still matters to them (when the best move
    // didn't), or sending them to a finished board so they can play anywhere (when the best move
    // didn't). These are at least an Inaccuracy (unless the search finds they cost nothing at
    // all, and so count as the best).
    if (!facts.winsBoard) {
      if (givesMattering(facts) && !givesMattering(bestFacts)) {
        if (atLeast('inaccuracy')) reason = 'gives-board';
      } else if (facts.sendsTo === null && bestFacts.sendsTo !== null && bestFacts.givesBoard === null) {
        if (atLeast('inaccuracy')) reason = 'gives-free';
      }
    }
  }
  // The first two moves each: no worse than an Inaccuracy (nothing can be won or lost yet, and the
  // search is least certain about the opening).
  if (index < 4 && order(grade) > order('inaccuracy')) grade = 'inaccuracy';
  // Great: the best move, when every other move was clearly worse (by 15% or more) and the game
  // wasn't already decided either way (and it isn't simply winning the game, which is never hard
  // to see).
  if (grade === 'best' && isBest && second !== null && before - second >= 0.15 && before > 0.1 && before < 1 && !facts.winsGame) grade = 'great';

  return {
    ...common,
    grade,
    loss,
    before,
    after,
    second,
    best: isBest ? null : toMove(best.m),
    bestFacts,
    bestLine: bestLineM ? bestLineM.map(toMove) : null,
    bestLineFacts: lineFactsAfter(best.m, bestLineM),
    reason,
    forcedWin: before === 1,
    forcedLoss,
    lost: before === 0,
  };
}
