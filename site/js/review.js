// The review at the end of a game: how good each move was, and why.
//
// Every finished game gets one (games with friends, with anyone, against the computer, games you
// watched, and games from your history). The engine (js/engine.js, through js/coach.js) looks hard
// at each move: it plays thousands of quick games from the position to see how each possible move
// works out, compares the move played with the best one it finds, and gives it a grade:
//   Great · Best · Excellent · Good · Inaccuracy · Mistake · Blunder   (and Forced: the only move)
// The panel shows each player's accuracy and how many of each grade they had, a chart of how the
// chances swung over the game, the turning points, and a list of every move. Picking a move (in
// the list, on the chart, with the slider, or with ← and →) shows that position on the board, with
// a note under the board saying what the move did, what it led to, what would have been better
// and why, and (for weaker moves) a tip. Two buttons in the note draw what would likely happen
// next, or the better move and what follows it, on the board as numbered marks.
//
// reviewPanel(panelEl, noteEl, { onPick, onResult }) makes one. onPick(index): a move was picked in
// the panel. onResult(index): what to draw on the board for the move on screen changed (its review
// arrived, or a line was shown or hidden). Its methods:
//   show(key, moves, names, you)  the game to review: key identifies it; names { X, O }; you: the
//                                 viewer's side ('X' / 'O'), or null for someone watching
//   select(index)                 the move on screen (1 = the first move, 0 = before any move)
//   hint(index)                   what to mark on the board for that move (see drawBoard in
//                                 js/app.js): { best, role, grade, line, back }
//   hide()

import { reviewGame } from './coach.js?v=2';
import { markSvg } from './marks.js?v=2';

const PLACES = ['top-left', 'top', 'top-right', 'left', 'middle', 'right', 'bottom-left', 'bottom', 'bottom-right'];
const LABEL = {
  great: 'Great', best: 'Best', excellent: 'Excellent', good: 'Good', inaccuracy: 'Inaccuracy', mistake: 'Mistake', blunder: 'Blunder', forced: 'Forced',
};
const PLURAL = {
  great: 'Great', best: 'Best', excellent: 'Excellent', good: 'Good', inaccuracy: 'Inaccuracies', mistake: 'Mistakes', blunder: 'Blunders',
};
const COUNTED = ['great', 'best', 'excellent', 'good', 'inaccuracy', 'mistake', 'blunder'];
const WEAK = ['inaccuracy', 'mistake', 'blunder'];
const SVG = 'http://www.w3.org/2000/svg';

const square = ({ board, cell }) => `the ${PLACES[cell]} square of the ${PLACES[board]} board`;
const boardName = (b) => `the ${PLACES[b]} board`;
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const other = (role) => (role === 'X' ? 'O' : 'X');

// A chance of winning (0 to 1, a draw counting as half) in words.
function pct(v) {
  if (v === 1) return 'a sure win';
  if (v === 0) return 'a sure loss';
  if (v > 0.99) return 'over 99%';
  if (v < 0.01) return 'under 1%';
  return `${Math.round(v * 100)}%`;
}

// A move's accuracy, 0 to 100, from how much it lowered the player's chance of winning (the same
// kind of curve chess sites use).
function accuracyOf(r) {
  const lost = Math.max(0, r.loss || 0) * 100;
  return Math.max(0, Math.min(100, 103.1668 * Math.exp(-0.04354 * lost) - 3.1669));
}

// How to name the two players in sentences about a move: the mover and their opponent, as "you"
// when it's the person looking, else by name, with verbs to match ("you win" / "Bob wins").
function people(r, names, you) {
  const p = (role) => {
    const isYou = role === you;
    const name = isYou ? 'you' : names[role];
    return {
      name,
      Name: isYou ? 'You' : name,
      they: isYou ? 'you' : 'they',
      They: isYou ? 'You' : 'They',
      them: isYou ? 'you' : 'them',
      poss: isYou ? 'your' : `${name}’s`,
      Poss: isYou ? 'Your' : `${name}’s`,
      s: isYou ? '' : 's',          // "win" + s
      es: isYou ? '' : 'es',        // "do" + es
      was: isYou ? 'were' : 'was',
      has: isYou ? 'have' : 'has',
      is: isYou ? 'are' : 'is',
    };
  };
  return { me: p(r.player), op: p(other(r.player)) };
}

// One move of a likely line, in words: "Bob: the left square of the bottom-right board, winning
// that board."
function stepText(m, f, role, names, you) {
  const who = role === you ? 'You' : names[role];
  let what = '';
  if (f) {
    if (f.winsGame) what = ', winning the game';
    else if (f.winsBoard) what = ', winning that board';
    else if (f.blocks) what = ', blocking';
    else if (f.drawsBoard) what = ', filling that board with no winner';
    else if (f.threat) what = ', making two in a row';
    if (!f.winsGame && f.sendsTo === null) what += `${what ? ' and' : ','} letting the other player go anywhere`;
  }
  return `${who}: ${square(m)}${what}.`;
}

// What to say about a move. Returns:
//   said     sentences: what the move did, where it sends the opponent, and what it leads to
//   better   (if there was a better move) a sentence naming it and saying why it's better
//   chances  the mover's chance of winning with the best move and after this one
//   tip      (weaker moves) a short lesson to take away, or ''
// names: { X, O }; you: the viewer's side or null.
export function explain(r, names, you) {
  const { me, op } = people(r, names, you);
  const f = r.facts;
  const b = r.bestFacts;
  const lf = r.lineFacts || [];
  const blf = r.bestLineFacts || [];
  const said = [];
  const weak = WEAK.includes(r.grade);

  // What it did (and, for a weaker move, what it didn't do).
  const sameBoard = Boolean(r.best) && r.best.board === r.board;
  if (f.winsGame) said.push('Wins the game!');
  else if (f.givesGame !== null) said.push(`This lets ${op.name} win the whole game, on ${boardName(f.givesGame)}.`);
  if (weak && b && !b.winsGame && b.winsBoard && !f.winsBoard) said.push(`It misses the chance to win ${boardName(r.best.board)}.`);
  else if (weak && b && b.blocks && !f.winsBoard && (!f.blocks || !sameBoard)) said.push(`It leaves ${op.poss} two in a row on ${boardName(r.best.board)} unblocked.`);
  if (!f.winsGame) {
    if (f.winsBoard) {
      let s = `Wins ${boardName(r.board)}`;
      if (f.blocks) s += `, which ${op.name} ${op.was} about to win`;
      if (f.bigBlock) s += `, and breaks up ${op.poss} line of boards`;
      s += '.';
      if (f.bigThreat !== null) s += ` ${me.Name} now ${me.has} two boards in a line: winning ${boardName(f.bigThreat)} would win the game.`;
      said.push(s);
    } else if (f.blocks) {
      said.push(`Stops ${op.name} winning ${boardName(r.board)}.`);
    } else if (f.drawsBoard) {
      said.push(`Fills ${boardName(r.board)} with no winner${f.bigBlock ? `, which breaks up ${op.poss} line of boards` : ''}.`);
    }
  }

  // Where it sends the opponent.
  if (!f.winsGame && f.givesGame === null) {
    if (f.sendsTo === null) {
      said.push(f.givesBoard !== null
        ? `It sends ${op.name} to a finished board, so ${op.they} can play anywhere, including ${boardName(f.givesBoard)}, which ${op.they} can win straight away.`
        : `It sends ${op.name} to a finished board, so ${op.they} can play anywhere.`);
    } else if (f.givesBoard !== null && f.givesMatters) {
      said.push(`It sends ${op.name} to ${boardName(f.sendsTo)}, where ${op.they} can win it straight away.`);
    } else if (f.givesBoard !== null) {
      said.push(`It sends ${op.name} to ${boardName(f.sendsTo)}. ${op.They} can win it, but it no longer helps ${op.them} on the big board.`);
    } else if (f.sentToThreat && f.threat && f.sendsTo === r.board && !f.winsBoard) {
      said.push(`It sets up two in a row on ${boardName(r.board)}, and sends ${op.name} straight back into that board to deal with it.`);
    } else if (f.sentToThreat) {
      said.push(`It sends ${op.name} to ${boardName(f.sendsTo)}, where ${me.name} ${me.has} two in a row for ${op.them} to deal with.`);
    } else if (f.sentDead) {
      said.push(`It sends ${op.name} to ${boardName(f.sendsTo)}, where ${op.they} can’t make three in a row any more.`);
    } else if (f.sentUseless) {
      said.push(`It sends ${op.name} to ${boardName(f.sendsTo)}, which can’t help ${op.them} on the big board any more.`);
    } else if (!weak || said.length === 0) {
      said.push(`It sends ${op.name} to ${boardName(f.sendsTo)}.`);
    }
  }
  if (!f.winsGame && !f.winsBoard && f.threat && f.givesGame === null && !r.forcedLoss && !(f.sentToThreat && f.sendsTo === r.board && f.givesBoard === null)) {
    said.push(`It also sets up two in a row on ${boardName(r.board)}.`);
  }
  if (!f.winsGame && f.givesGame === null && r.forcedLoss) said.push(`After this, ${op.name} can force a win whatever ${me.name} do${me.es}.`);
  // Marked down by a rule (see analysePosition in js/engine.js), even though the numbers barely move.
  if (r.reason && r.loss < 0.045) {
    said.push(r.reason === 'gives-board'
      ? `By the numbers it doesn’t cost much here, but letting ${op.them} win a board that still matters is a habit worth breaking.`
      : `By the numbers it doesn’t cost much here, but giving ${op.them} a free choice of board is a habit worth breaking.`);
  }

  // What it leads to, looking a few moves ahead: a board won back, a board won after the
  // opponent's best answer, or a board the opponent wins a little later.
  const gaveBoard = !f.winsGame && f.givesGame === null && f.givesBoard !== null && f.givesMatters;
  if (gaveBoard && lf[0]?.winsBoard && lf[1]?.winsBoard) {
    said.push(`If ${op.they} take${op.s} it, ${me.name} can win ${boardName(r.line[1].board)} back.`);
  } else if (gaveBoard && (r.grade === 'great' || r.grade === 'best' || r.grade === 'excellent')) {
    said.push(f.blocks || f.winsBoard
      ? 'Giving up that board was the price, and it was worth paying.'
      : r.second !== null && r.before - r.second < 0.02
        ? 'That gives up a board, but the other moves were no better here.'
        : 'That gives up a board, but every other move was worse.');
  } else if (!weak && !f.winsGame && f.givesBoard === null && lf[1]?.winsBoard && !lf[0]?.winsBoard) {
    said.push(`After ${op.poss} best answer, ${me.name} can win ${boardName(r.line[1].board)}.`);
  } else if (weak && !f.winsGame && f.givesGame === null && f.givesBoard === null && !r.forcedLoss && !(r.forcedWin && r.best)) {
    // Looking further ahead: the first board (or the game) the opponent wins in the likely play.
    const k = lf.findIndex((x, j) => j % 2 === 0 && (x.winsBoard || x.winsGame));
    const mineFirst = lf.findIndex((x, j) => j % 2 === 1 && (x.winsBoard || x.winsGame));
    if (k >= 0 && (mineFirst < 0 || mineFirst > k)) {
      const when = k === 0 ? 'straight away' : `within ${k + 1} moves`;
      said.push(lf[k].winsGame
        ? `Looking ahead, with good play ${op.name} can then win the game ${when}.`
        : `Looking ahead, with good play ${op.name} then win${op.s} ${boardName(r.line[k].board)} ${when}.`);
    } else if (r.loss >= 0.09) {
      said.push(`The trouble comes further ahead than the next few moves: from here, the computer’s quick games go clearly worse for ${me.name}.`);
    }
  }

  // How the position stood.
  if (r.grade === 'great' && r.second !== null) {
    said.push(`The only good move here: every other move left ${me.name} with ${pct(r.second)} or less.`);
  } else if (r.lost && !f.winsGame) {
    said.push(r.best
      ? `The game was already lost if ${op.name} play${op.s} perfectly, but this makes it easy for ${op.them}.`
      : `The game was already lost if ${op.name} play${op.s} perfectly, so no move could save it.`);
  } else if (r.forcedWin && !f.winsGame && !r.best) {
    said.push(`${me.Name} ${me.is} winning by force, and this keeps the win on track.`);
  } else if (r.forcedWin && r.best && !b?.winsGame) {
    said.push(`${me.Name} had a forced win, and this lets it slip.`);
  }
  if (r.grade === 'forced') said.push('It was the only legal move.');

  // The better move, and why: what it does that this move didn't.
  let better = '';
  if (r.best) {
    const does = []; // "wins the left board", ... (after "It")
    let but = '';    // what it gives up, if anything
    if (b.winsGame) does.push('wins the game');
    else {
      if (b.winsBoard && (!f.winsBoard || !sameBoard)) does.push(`wins ${boardName(r.best.board)}${b.bigThreat !== null ? ' and leaves two boards in a line' : ''}`);
      else if (b.blocks && (!f.blocks || !sameBoard)) does.push(`stops ${op.name} winning ${boardName(r.best.board)}`);
      else if (b.drawsBoard && b.bigBlock && !f.bigBlock) does.push(`fills ${boardName(r.best.board)}, breaking up ${op.poss} line of boards`);
      if (b.givesGame === null && b.givesBoard === null && b.sendsTo !== null && (f.givesBoard !== null || f.sendsTo === null)) {
        does.push(`sends ${op.name} to ${boardName(b.sendsTo)} instead, where ${op.they} can’t win anything straight away`);
      } else if (b.sendsTo !== null && b.givesGame === null && b.givesBoard !== null && !b.givesMatters && f.givesBoard !== null && f.givesMatters) {
        does.push(`sends ${op.name} to ${boardName(b.sendsTo)} instead, where winning wouldn’t help ${op.them} on the big board`);
      } else if (b.sendsTo !== null && b.sentToThreat && !f.sentToThreat) {
        does.push(`sends ${op.name} to ${boardName(b.sendsTo)}, where ${me.name} ${me.has} two in a row for ${op.them} to deal with`);
      } else if (b.sendsTo !== null && b.sentDead && !f.sentDead) {
        does.push(`sends ${op.name} to ${boardName(b.sendsTo)}, where ${op.they} can’t make three in a row`);
      } else if (b.sendsTo !== null && b.sentUseless && !f.sentUseless && b.givesBoard === null) {
        does.push(`sends ${op.name} to ${boardName(b.sendsTo)}, which can’t help ${op.them} on the big board`);
      }
      // Looking further ahead: the first board the mover wins in the likely play after it.
      let ahead = '';
      if (!b.winsBoard) {
        const k = blf.findIndex((x, j) => j % 2 === 1 && (x.winsBoard || x.winsGame));
        const theirsFirst = blf.findIndex((x, j) => j % 2 === 0 && (x.winsBoard || x.winsGame));
        if (k >= 0 && (theirsFirst < 0 || theirsFirst > k)) {
          ahead = blf[k].winsGame ? `would likely lead to winning the game within ${k + 2} moves` : `would likely win ${me.name} ${boardName(r.bestLine[k].board)} within ${k + 2} moves`;
        }
      }
      if (does.length < 2 && !ahead && b.threat && !f.threat) does.push(`sets up two in a row on ${boardName(r.best.board)}`);
      const bestGives = b.givesBoard !== null && b.givesMatters && b.givesGame === null;
      if (ahead) does.splice(1, 0, ahead);
      if (!does.length && b.sendsTo !== null && b.sendsTo !== f.sendsTo && b.givesBoard === null) does.push(`sends ${op.name} to ${boardName(b.sendsTo)} instead`);
      if (bestGives) {
        if (r.forcedWin) but = `${op.Name} can win ${boardName(b.givesBoard)} after it, but the forced win stays on track.`;
        else if (f.givesBoard !== null) but = `It lets ${op.name} win ${boardName(b.givesBoard)} instead, which costs less.`;
        else if (blf[0]?.winsBoard && blf[1]?.winsBoard) but = `It lets ${op.name} win ${boardName(b.givesBoard)}, but then ${me.name} win${me.s} ${boardName(r.bestLine[1].board)}.`;
        else if (blf[1]?.winsBoard && !ahead) but = `It lets ${op.name} win ${boardName(b.givesBoard)}, but after ${op.poss} best answer ${me.name} can win ${boardName(r.bestLine[1].board)}.`;
        else but = `It lets ${op.name} win ${boardName(b.givesBoard)}, but still works out better.`;
      }
      if (r.forcedWin) does.unshift('leads to a forced win');
    }
    better = `Better: ${square(r.best)}.`;
    if (does.length) better += ` It ${does.slice(0, 2).join(', and ')}.`;
    if (but) better += ` ${but}`;
  }

  // Chances.
  let chances = '';
  if (r.grade !== 'forced' && !f.winsGame && !r.lost) {
    chances = r.best
      ? `${me.Poss} chances: ${pct(r.before)} with the best move, ${pct(r.after)} after this one.`
      : `${me.Poss} chances after this move: ${pct(r.after)}.`;
  }

  // A lesson, for weaker moves.
  let tip = '';
  if (weak && r.best) {
    if (f.givesGame !== null) tip = 'Before each move, look at the board your square sends them to. If winning it would give them three boards in a row, send them somewhere else.';
    else if (b.winsGame) tip = 'Every move, check first: can you win the whole game right now?';
    else if (r.forcedLoss) tip = 'Watch the big board. When they have two boards in a line, every move has to keep them out of the third.';
    else if (r.reason === 'gives-board' || (f.givesBoard !== null && f.givesMatters && !(b.givesBoard !== null && b.givesMatters))) tip = 'The square you pick decides which board they play in next. Before you play, check whether they could win that board in one move, and if so, look for a square that sends them somewhere safer.';
    else if (r.reason === 'gives-free' || (f.sendsTo === null && b.sendsTo !== null)) tip = 'Sending them to a finished board lets them play anywhere they like, which is usually a gift. Prefer squares that send them to a board that’s still open.';
    else if (b.winsBoard && !f.winsBoard) tip = 'When you can win a small board that still matters, taking it is usually right.';
    else if (b.blocks && !f.blocks) tip = 'When they have two in a row in the board you’re playing in, blocking is often the most important move.';
    else if (b.bigBlock) tip = 'Keep an eye on the big board: when they have two boards in a line, stop them getting the third.';
    else if (r.grade !== 'inaccuracy') tip = 'Compare where each of your squares would send them, and pick the one that leaves them the fewest good options.';
  }

  return { said, better, chances, tip };
}

// Why a move was a turning point, as a short sentence ("You let Bob win the top board").
function turningText(r, names, you) {
  const { me, op } = people(r, names, you);
  const f = r.facts;
  const b = r.bestFacts || {};
  let did = '';
  if (f.givesGame !== null) did = `let ${op.name} win the game`;
  else if (b.winsGame) did = 'missed a win of the game';
  else if (r.forcedLoss) did = `let ${op.name} force a win`;
  else if (r.forcedWin && r.best) did = 'let a forced win slip';
  else if (f.givesBoard !== null && f.givesMatters && !(b.givesBoard !== null && b.givesMatters)) did = `let ${op.name} win ${boardName(f.givesBoard)}`;
  else if (f.sendsTo === null && b.sendsTo !== null) did = `let ${op.name} play anywhere`;
  else if (b.winsBoard && !f.winsBoard) did = `missed winning ${boardName(r.best.board)}`;
  else if (b.blocks && !f.blocks) did = `didn’t stop ${op.name} winning ${boardName(r.best.board)}`;
  if (did) return `${me.Name} ${did}`;
  return `${me.Poss} chances fell from ${pct(r.before)} to ${pct(r.after)}`;
}

let panels = 0; // for ids that must be different in each panel

export function reviewPanel(panel, note, { onPick = () => {}, onResult = () => {} } = {}) {
  const uid = `rv${++panels}`;
  let key = null;
  let moves = [];
  let names = { X: 'X', O: 'O' };
  let you = null;
  let results = [];
  let job = null;
  let selected = null;
  let finished = false;
  let lineMode = null; // null, 'next' (what happens after the move) or 'better' (the better move's line)

  // The panel's parts, made once.
  panel.replaceChildren();
  const title = document.createElement('h2');
  title.className = 'review-title';
  title.textContent = 'Game review';
  const progress = document.createElement('div');
  progress.className = 'review-progress';
  const progressText = document.createElement('span');
  const bar = document.createElement('span');
  bar.className = 'review-bar';
  const fill = document.createElement('i');
  bar.append(fill);
  progress.append(progressText, bar);
  const summary = document.createElement('table');
  summary.className = 'review-summary';
  const chart = document.createElement('div');
  chart.className = 'review-chart';
  chart.hidden = true;
  const turning = document.createElement('div');
  turning.className = 'review-turning';
  turning.hidden = true;
  const list = document.createElement('ol');
  list.className = 'review-moves';
  list.setAttribute('aria-label', 'Every move, with its grade');
  const foot = document.createElement('p');
  foot.className = 'review-foot';
  foot.textContent = 'Worked out on this device: from every position the computer plays out thousands of quick games to see how each move works out. Chances count a draw as half a win. Tap a move to see it on the board.';
  panel.append(title, progress, summary, chart, turning, list, foot);

  panel.addEventListener('click', (e) => {
    const row = e.target.closest('[data-index]');
    if (row && panel.contains(row)) onPick(Number(row.dataset.index));
  });

  function nameOf(role) {
    return role === you ? 'You' : names[role];
  }

  function renderProgress() {
    const done = results.filter(Boolean).length;
    progress.hidden = finished;
    progressText.textContent = `Looking hard at every move… ${done} of ${moves.length}`;
    fill.style.width = `${moves.length ? (100 * done) / moves.length : 0}%`;
  }

  function renderSummary() {
    summary.replaceChildren();
    const done = results.filter(Boolean);
    if (!done.length) { summary.hidden = true; return; }
    summary.hidden = false;
    const head = document.createElement('tr');
    head.append(document.createElement('th'));
    for (const role of ['X', 'O']) {
      const th = document.createElement('th');
      th.scope = 'col';
      const mark = document.createElement('span');
      mark.className = `mark mark-${role}`;
      mark.append(markSvg(role));
      const name = document.createElement('span');
      name.className = 'review-name';
      name.textContent = nameOf(role);
      const mine = done.filter((r) => r.player === role && r.grade !== 'forced');
      const acc = document.createElement('span');
      acc.className = 'review-accuracy';
      acc.textContent = mine.length ? `${Math.round(mine.reduce((a, r) => a + accuracyOf(r), 0) / mine.length)}%` : '–';
      acc.title = 'Accuracy: 100% means every move was the best one the computer found';
      th.append(mark, name, acc);
      head.append(th);
    }
    summary.append(head);
    for (const g of COUNTED) {
      const n = { X: 0, O: 0 };
      for (const r of done) if (r.grade === g) n[r.player]++;
      if (g === 'great' && !n.X && !n.O) continue; // only when someone had one
      const tr = document.createElement('tr');
      const th = document.createElement('th');
      th.scope = 'row';
      const badge = document.createElement('span');
      badge.className = `grade-dot grade-${g}`;
      th.append(badge, PLURAL[g]);
      tr.append(th);
      for (const role of ['X', 'O']) {
        const td = document.createElement('td');
        td.textContent = n[role];
        if (!n[role]) td.className = 'zero';
        tr.append(td);
      }
      summary.append(tr);
    }
  }

  // ---------- the chart: how the chances swung ----------

  // X's chance of winning after each move (index 0: the start).
  function series() {
    const pts = [results[0].player === 'X' ? results[0].before : 1 - results[0].before];
    results.forEach((r, i) => { pts[i + 1] = r.player === 'X' ? r.after : 1 - r.after; });
    return pts;
  }

  let chartGeom = null; // { x(i), y(p), n, pts } of the chart as drawn
  const tip = document.createElement('div');
  tip.className = 'review-chart-tip';
  tip.hidden = true;

  function svgEl(tag, attrs, cls) {
    const el = document.createElementNS(SVG, tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
    if (cls) el.setAttribute('class', cls);
    return el;
  }

  function renderChart() {
    chartGeom = null;
    if (!finished || moves.length < 2 || results.length < moves.length || results.some((r) => !r)) { chart.hidden = true; return; }
    chart.hidden = false;
    chart.replaceChildren();
    const top = document.createElement('div');
    top.className = 'review-chart-label';
    top.textContent = `Better for ${nameOf('X')} (X)`;
    const bottom = document.createElement('div');
    bottom.className = 'review-chart-label';
    bottom.textContent = `Better for ${nameOf('O')} (O)`;
    const box = document.createElement('div');
    box.className = 'review-chart-box';
    chart.append(top, box, bottom);

    const w = Math.max(200, Math.round(box.clientWidth || panel.clientWidth - 32 || 280));
    const h = 96;
    const pad = 6;
    const n = moves.length;
    const pts = series();
    const gutter = 34; // room on the right for the "Even" label
    const x = (i) => pad + (i * (w - pad - gutter)) / n;
    const y = (p) => pad + (1 - p) * (h - 2 * pad);
    const mid = y(0.5);
    chartGeom = { x, y, n, pts };

    const svg = svgEl('svg', { viewBox: `0 0 ${w} ${h}`, width: w, height: h, role: 'img' }, 'review-chart-svg');
    // A summary for screen readers (the list of moves below has every grade).
    const swings = results.map((r, i) => ({ r, i })).filter(({ r }) => r.grade === 'mistake' || r.grade === 'blunder')
      .sort((a, c) => c.r.loss - a.r.loss).slice(0, 3);
    svg.setAttribute('aria-label', `Chart of how the chances swung over the game, from the start to move ${n}.${swings.length ? ` Biggest swings: ${swings.map(({ r, i }) => `move ${i + 1} (${nameOf(r.player)}, ${LABEL[r.grade]})`).join(', ')}.` : ''}`);
    const defs = svgEl('defs', {});
    const clipTop = svgEl('clipPath', { id: `${uid}-top` });
    clipTop.append(svgEl('rect', { x: 0, y: 0, width: w, height: mid }));
    const clipBottom = svgEl('clipPath', { id: `${uid}-bottom` });
    clipBottom.append(svgEl('rect', { x: 0, y: mid, width: w, height: h - mid }));
    defs.append(clipTop, clipBottom);
    svg.append(defs);

    const line = pts.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p).toFixed(1)}`).join(' ');
    const area = `${line} L${x(n).toFixed(1)},${mid} L${x(0).toFixed(1)},${mid} Z`;
    svg.append(
      svgEl('path', { d: area, 'clip-path': `url(#${uid}-top)` }, 'review-chart-wash wash-X'),
      svgEl('path', { d: area, 'clip-path': `url(#${uid}-bottom)` }, 'review-chart-wash wash-O'),
      svgEl('line', { x1: pad, x2: x(n), y1: mid, y2: mid }, 'review-chart-even'),
    );
    const even = svgEl('text', { x: x(n) + 6, y: mid + 4, 'text-anchor': 'start' }, 'review-chart-even-label');
    even.textContent = 'Even';
    svg.append(even, svgEl('path', { d: line }, 'review-chart-line'));
    // The moves that swung the game: dots in their grade's colour.
    results.forEach((r, i) => {
      if (r.grade !== 'mistake' && r.grade !== 'blunder') return;
      svg.append(svgEl('circle', { cx: x(i + 1).toFixed(1), cy: y(pts[i + 1]).toFixed(1), r: 4 }, `review-chart-dot grade-${r.grade}`));
    });
    // The move on screen.
    const at = svgEl('g', {}, 'review-chart-at');
    at.append(svgEl('line', { y1: pad, y2: h - pad, x1: 0, x2: 0 }), svgEl('circle', { r: 4, cx: 0, cy: 0 }));
    svg.append(at);
    // Hovering: a line under the pointer and a note on that move.
    const cross = svgEl('line', { y1: pad, y2: h - pad, x1: 0, x2: 0 }, 'review-chart-cross');
    cross.style.display = 'none';
    svg.append(cross);
    const hit = svgEl('rect', { x: 0, y: 0, width: w, height: h }, 'review-chart-hit');
    svg.append(hit);
    box.append(svg, tip);

    const indexAt = (e) => {
      const rect = svg.getBoundingClientRect();
      const px = ((e.clientX - rect.left) / rect.width) * w;
      return Math.max(0, Math.min(n, Math.round(((px - pad) / (w - pad - gutter)) * n)));
    };
    hit.addEventListener('pointermove', (e) => {
      const i = indexAt(e);
      cross.style.display = '';
      cross.setAttribute('x1', x(i));
      cross.setAttribute('x2', x(i));
      const p = pts[i];
      const lead = p >= 0.5 ? `${nameOf('X')} (X) ${pct(p)}` : `${nameOf('O')} (O) ${pct(1 - p)}`;
      if (i === 0) tip.textContent = `Start · ${lead}`;
      else {
        const r = results[i - 1];
        tip.textContent = `Move ${i} · ${nameOf(r.player)} · ${LABEL[r.grade]} · ${lead}`;
      }
      tip.hidden = false;
      const left = Math.max(0, Math.min(w - tip.offsetWidth, x(i) - tip.offsetWidth / 2));
      tip.style.left = `${left}px`;
    });
    hit.addEventListener('pointerleave', () => { cross.style.display = 'none'; tip.hidden = true; });
    hit.addEventListener('click', (e) => onPick(indexAt(e)));
    placeChartMarker();
  }

  function placeChartMarker() {
    const at = chart.querySelector('.review-chart-at');
    if (!at || !chartGeom) return;
    const i = Math.max(0, Math.min(chartGeom.n, selected ?? chartGeom.n));
    at.setAttribute('transform', `translate(${chartGeom.x(i).toFixed(1)},0)`);
    at.querySelector('circle').setAttribute('cy', chartGeom.y(chartGeom.pts[i]).toFixed(1));
  }

  // Redraw the chart if the panel changes width (a phone turned round, a window resized).
  let lastWidth = 0;
  if (typeof ResizeObserver !== 'undefined') {
    new ResizeObserver(() => {
      const wNow = panel.clientWidth;
      if (wNow && wNow !== lastWidth) { lastWidth = wNow; if (chartGeom) renderChart(); }
    }).observe(panel);
  }

  // ---------- turning points ----------

  function renderTurning() {
    turning.replaceChildren();
    if (!finished) { turning.hidden = true; return; }
    const big = results.map((r, i) => ({ r, i })).filter(({ r }) => r && r.best && (r.grade === 'mistake' || r.grade === 'blunder'))
      .sort((a, c) => c.r.loss - a.r.loss).slice(0, 3).sort((a, c) => a.i - c.i);
    if (!big.length) { turning.hidden = true; return; }
    turning.hidden = false;
    const h = document.createElement('h3');
    h.className = 'review-subtitle';
    h.textContent = big.length === 1 ? 'The turning point' : 'Turning points';
    const ul = document.createElement('ul');
    for (const { r, i } of big) {
      const li = document.createElement('li');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'review-turn';
      btn.dataset.index = i + 1;
      const badge = document.createElement('span');
      badge.className = `grade-badge grade-${r.grade}`;
      badge.textContent = LABEL[r.grade];
      const text = document.createElement('span');
      text.textContent = `Move ${i + 1}: ${turningText(r, names, you)}`;
      btn.append(badge, text);
      li.append(btn);
      ul.append(li);
    }
    turning.append(h, ul);
  }

  // ---------- the list of moves ----------

  function moveRow(i) {
    const r = results[i];
    const m = moves[i];
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'review-move';
    btn.dataset.index = i + 1;
    if (selected === i + 1) btn.classList.add('selected');
    const num = document.createElement('span');
    num.className = 'review-num';
    num.textContent = i + 1;
    const mark = document.createElement('span');
    const player = r ? r.player : (i % 2 === 0 ? 'X' : 'O');
    mark.className = `mark mark-${player}`;
    mark.append(markSvg(player));
    const where = document.createElement('span');
    where.className = 'review-where';
    where.textContent = `${PLACES[m.board]} board · ${PLACES[m.cell]}`;
    const grade = document.createElement('span');
    grade.className = r ? `grade-badge grade-${r.grade}` : 'grade-badge grade-wait';
    grade.textContent = r ? LABEL[r.grade] : '…';
    btn.append(num, mark, where, grade);
    btn.setAttribute('aria-label', `Move ${i + 1}, ${nameOf(player)}: ${square(m)}. ${r ? LABEL[r.grade] : 'Not looked at yet'}.`);
    li.append(btn);
    return li;
  }

  function renderList() {
    list.replaceChildren(...moves.map((_, i) => moveRow(i)));
  }

  function updateRow(i) {
    const old = list.children[i];
    if (old) old.replaceWith(moveRow(i));
  }

  // Keep the selected move in view inside the list (without scrolling the page).
  function scrollToSelected() {
    const row = list.querySelector('.review-move.selected');
    if (!row || list.scrollHeight <= list.clientHeight) return;
    const top = row.offsetTop; // the list is the rows' positioned parent
    if (top < list.scrollTop) list.scrollTop = top - 4;
    else if (top + row.offsetHeight > list.scrollTop + list.clientHeight) list.scrollTop = top + row.offsetHeight - list.clientHeight + 4;
  }

  // ---------- the note under the board ----------

  function para(cls, text) {
    const p = document.createElement('p');
    p.className = cls;
    p.textContent = text;
    return p;
  }

  // The likely line to show on the board, written out: [{ m, role, n, text }].
  function lineSteps(r) {
    if (lineMode === 'next' && r.line?.length) {
      return r.line.slice(0, 5).map((m, k) => {
        const role = k % 2 ? r.player : other(r.player);
        return { m, role, n: k + 1, text: stepText(m, r.lineFacts?.[k], role, names, you) };
      });
    }
    if (lineMode === 'better' && r.best) {
      const ms = [r.best, ...(r.bestLine || [])].slice(0, 5);
      const fs = [r.bestFacts, ...(r.bestLineFacts || [])];
      return ms.map((m, k) => {
        const role = k % 2 ? other(r.player) : r.player;
        return { m, role, n: k + 1, text: stepText(m, fs[k], role, names, you) };
      });
    }
    return [];
  }

  function lineButton(mode, label, pressed) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn review-line-btn';
    btn.textContent = label;
    btn.setAttribute('aria-pressed', String(pressed));
    btn.addEventListener('click', () => {
      lineMode = lineMode === mode ? null : mode;
      renderNote();
      onResult(selected);
    });
    return btn;
  }

  function renderNote() {
    note.replaceChildren();
    if (!key) { note.hidden = true; return; }
    note.hidden = false;
    const i = selected;
    if (!i) {
      note.append(para('review-note-text', 'Start of the game. Step forward to see how good each move was, and why.'));
      return;
    }
    const r = results[i - 1];
    const m = moves[i - 1];
    const head = document.createElement('p');
    head.className = 'review-note-head';
    const player = r ? r.player : (i % 2 === 1 ? 'X' : 'O');
    const badge = document.createElement('span');
    badge.className = r ? `grade-badge grade-${r.grade}` : 'grade-badge grade-wait';
    badge.textContent = r ? LABEL[r.grade] : 'Looking…';
    const who = document.createElement('strong');
    who.textContent = `Move ${i} · ${nameOf(player)} (${player})`;
    head.append(badge, ' ', who, `: ${square(m)}.`);
    note.append(head);
    if (!r) {
      note.append(para('review-note-text', 'Still looking at this move…'));
      return;
    }
    const { said, better, chances, tip: lesson } = explain(r, names, you);
    note.append(para('review-note-text', said.join(' ')));
    if (better) note.append(para('review-note-better', better));
    if (chances) note.append(para('review-note-chances', chances));
    if (lesson) {
      const p = para('review-note-tip', '');
      const strong = document.createElement('strong');
      strong.textContent = 'Tip: ';
      p.append(strong, lesson);
      note.append(p);
    }
    // Buttons to draw the likely line, or the better move's line, on the board.
    if (lineMode === 'better' && !r.best) lineMode = null;
    const canNext = r.line?.length > 0 && !r.facts.winsGame;
    if (lineMode === 'next' && !canNext) lineMode = null;
    if (canNext || r.best) {
      const row = document.createElement('div');
      row.className = 'review-line-buttons';
      if (canNext) row.append(lineButton('next', 'Show what happens next', lineMode === 'next'));
      if (r.best) row.append(lineButton('better', 'Show the better move', lineMode === 'better'));
      note.append(row);
    }
    const steps = lineSteps(r);
    if (steps.length) {
      note.append(para('review-line-intro', lineMode === 'next'
        ? 'What would likely happen next, with good play (numbered on the board):'
        : 'The board before this move, with the better move and what would likely follow (numbered on the board):'));
      const ol = document.createElement('ol');
      ol.className = 'review-line';
      for (const s of steps) {
        const li = document.createElement('li');
        const mark = document.createElement('span');
        mark.className = `mark mark-${s.role}`;
        mark.append(markSvg(s.role));
        li.append(mark, s.text);
        ol.append(li);
      }
      note.append(ol);
    }
  }

  function renderAll() {
    renderProgress();
    renderSummary();
    renderChart();
    renderTurning();
    renderNote();
  }

  return {
    show(newKey, newMoves, newNames, viewer) {
      const fixedNames = { X: newNames.X || 'X', O: newNames.O || 'O' };
      const newYou = viewer || null;
      if (newKey === key) {
        if (fixedNames.X !== names.X || fixedNames.O !== names.O || newYou !== you) {
          names = fixedNames;
          you = newYou;
          renderList();
          renderAll();
        }
        return;
      }
      names = fixedNames;
      you = newYou;
      job?.stop();
      key = newKey;
      moves = newMoves.map(({ board, cell }) => ({ board, cell }));
      results = [];
      finished = false;
      selected = null;
      lineMode = null;
      panel.hidden = false;
      renderList();
      renderAll();
      const mine = key;
      job = reviewGame(moves, (i, r) => {
        if (key !== mine) return;
        results[i] = r;
        updateRow(i);
        renderProgress();
        renderSummary();
        if (selected === i + 1) { renderNote(); onResult(i + 1); }
      });
      job.done.then(() => {
        if (key !== mine) return;
        finished = true;
        renderAll();
      }).catch(() => {
        if (key !== mine) return;
        progressText.textContent = "The review couldn't be worked out on this device.";
      });
    },
    select(index) {
      if (!key) return;
      if (index === selected) return;
      selected = index;
      for (const row of list.querySelectorAll('.review-move')) row.classList.toggle('selected', Number(row.dataset.index) === index);
      scrollToSelected();
      placeChartMarker();
      renderNote();
    },
    hint(index) {
      if (!key || !index) return null;
      const r = results[index - 1];
      if (!r) return null;
      const out = { best: r.best, role: r.player, grade: r.grade, line: null, back: false };
      if (index === selected && lineMode) {
        const steps = lineSteps(r);
        if (steps.length) {
          out.line = steps.map((s) => ({ board: s.m.board, cell: s.m.cell, role: s.role, n: s.n }));
          out.back = lineMode === 'better';
          out.best = null; // the line's own numbered marks take its place
        }
      }
      return out;
    },
    hide() {
      job?.stop();
      job = null;
      key = null;
      results = [];
      lineMode = null;
      chartGeom = null;
      panel.hidden = true;
      note.hidden = true;
    },
    get key() { return key; },
  };
}
