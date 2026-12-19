// The review at the end of a game: how good each move was, and why.
//
// Every finished game gets one (games with friends, with anyone, against the computer, games you
// watched, and games from your history). The engine (js/engine.js, through js/coach.js) looks at
// each move, compares it with the best move it can find, and gives it a grade:
//   Best · Excellent · Good · Inaccuracy · Mistake · Blunder   (and Forced: the only legal move)
// The panel shows each player's accuracy and how many of each grade they had, and a list of every
// move. Picking a move (in the list, with the slider, or with ← and →) shows that position on the
// board, with a note under the board saying what the move did and what would have been better,
// and the better square outlined on the board.
//
// reviewPanel(panelEl, noteEl, { onPick, onResult }) makes one. onPick(index): a move was picked in
// the list. onResult(index): the review of the move on screen just arrived. Its methods:
//   show(key, moves, names, you)  the game to review: key identifies it; names { X, O }; you: the
//                                 viewer's side ('X' / 'O'), or null for someone watching
//   select(index)                 the move on screen (1 = the first move, 0 = before any move)
//   hint(index)                   what to mark on the board for that move: { best, role, grade }
//   hide()

import { reviewGame } from './coach.js?v=1';
import { markSvg } from './marks.js?v=2';

const PLACES = ['top-left', 'top', 'top-right', 'left', 'middle', 'right', 'bottom-left', 'bottom', 'bottom-right'];
const LABEL = {
  best: 'Best', excellent: 'Excellent', good: 'Good', inaccuracy: 'Inaccuracy', mistake: 'Mistake', blunder: 'Blunder', forced: 'Forced',
};
const PLURAL = {
  best: 'Best', excellent: 'Excellent', good: 'Good', inaccuracy: 'Inaccuracies', mistake: 'Mistakes', blunder: 'Blunders',
};
const COUNTED = ['best', 'excellent', 'good', 'inaccuracy', 'mistake', 'blunder'];

const square = ({ board, cell }) => `${PLACES[cell]} square of the ${PLACES[board]} board`;
const boardName = (b) => `${PLACES[b]} board`;

// A move's accuracy, 0 to 100, from how much it lowered the player's chance of winning (the same
// kind of curve chess sites use).
function accuracyOf(r) {
  const lost = Math.max(0, r.loss || 0) * 100;
  return Math.max(0, Math.min(100, 103.1668 * Math.exp(-0.04354 * lost) - 3.1669));
}

// The sentences about a move: what it did, and (if it wasn't the best) what would have been better.
// names: { X, O }; you: the viewer's side or null.
export function explain(r, names, you) {
  const opp = r.player === 'X' ? 'O' : 'X';
  const them = opp === you ? 'you' : names[opp]; // the opponent, by name (or "you")
  const they = opp === you ? 'you' : 'they';
  const f = r.facts;
  const said = [];

  if (f.winsGame) said.push('Wins the game!');
  if (!f.winsGame && f.givesGame !== null) said.push(`This lets ${them} win the whole game straight away on the ${boardName(f.givesGame)}.`);
  else if (!f.winsGame && r.allowsForcedLoss) said.push(`After this, ${them} can force a win, whatever happens next.`);
  if (!f.winsGame && f.winsBoard) said.push(`Wins the ${boardName(r.board)}${f.blocks ? `, which ${them} was about to win` : ''}.`);
  else if (!f.winsGame && f.blocks) said.push(`Stops ${them} winning the ${boardName(r.board)}.`);
  if (!f.winsGame && f.givesGame === null) {
    if (f.sendsTo === null) {
      said.push(f.givesBoard !== null
        ? `Sends ${them} to a finished board, so ${they} can play anywhere, including the ${boardName(f.givesBoard)}, which ${they} can win straight away.`
        : `Sends ${them} to a finished board, so ${they} can play anywhere.`);
    } else if (f.givesBoard !== null) {
      said.push(`Sends ${them} to the ${boardName(f.sendsTo)}, where ${they} can win it straight away.`);
    }
  }
  if (!f.winsGame && !f.winsBoard && f.threat && f.givesGame === null && !r.allowsForcedLoss && said.length < 2) said.push(`Sets up two in a row on the ${boardName(r.board)}.`);

  if (!said.length) {
    said.push({
      best: r.forcedWin ? 'The strongest move: it keeps a winning attack going.' : 'The strongest move here.',
      excellent: 'Almost as strong as the best move.',
      good: 'A decent move, but there was a stronger one.',
      inaccuracy: 'Not the best: it gives away a little of the advantage.',
      mistake: 'This gives away a lot of the advantage.',
      blunder: 'A big mistake that swings the game.',
      forced: 'The only legal move.',
    }[r.grade]);
  }

  let better = '';
  if (r.best) {
    const b = r.bestFacts || {};
    let why = '';
    if (b.winsGame) why = ', which wins the game';
    else if (b.winsBoard) why = ', which wins that board';
    else if (b.blocks) why = `, which stops ${them} winning that board`;
    else if ((f.sendsTo === null || f.givesBoard !== null) && b.sendsTo !== null && b.givesBoard === null) {
      why = `, which sends ${them} to the ${boardName(b.sendsTo)}, where ${they} can't win anything straight away`;
    } else if (b.threat) why = ', which sets up two in a row';
    if (r.forcedWin && !b.winsGame) why += `${why ? ' and' : ', which'} leads to a forced win`;
    better = `Better: the ${square(r.best)}${why}.`;
  }
  return { said: said.slice(0, 2), better };
}

export function reviewPanel(panel, note, { onPick = () => {}, onResult = () => {} } = {}) {
  let key = null;
  let moves = [];
  let names = { X: 'X', O: 'O' };
  let you = null;
  let results = [];
  let job = null;
  let selected = null;
  let finished = false;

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
  const list = document.createElement('ol');
  list.className = 'review-moves';
  list.setAttribute('aria-label', 'Every move, with its grade');
  const foot = document.createElement('p');
  foot.className = 'review-foot';
  foot.textContent = 'Worked out on this device by the computer player at its strongest, looking several moves ahead from every position. Tap a move to see it on the board.';
  panel.append(title, progress, summary, list, foot);

  list.addEventListener('click', (e) => {
    const row = e.target.closest('[data-index]');
    if (row) onPick(Number(row.dataset.index));
  });

  function nameOf(role) {
    return role === you ? 'You' : names[role];
  }

  function renderProgress() {
    const done = results.filter(Boolean).length;
    progress.hidden = finished;
    progressText.textContent = `Looking at every move… ${done} of ${moves.length}`;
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
      const tr = document.createElement('tr');
      const th = document.createElement('th');
      th.scope = 'row';
      const badge = document.createElement('span');
      badge.className = `grade-dot grade-${g}`;
      th.append(badge, PLURAL[g]);
      tr.append(th);
      for (const role of ['X', 'O']) {
        const td = document.createElement('td');
        const n = done.filter((r) => r.player === role && r.grade === g).length;
        td.textContent = n;
        if (!n) td.className = 'zero';
        tr.append(td);
      }
      summary.append(tr);
    }
  }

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
    btn.setAttribute('aria-label', `Move ${i + 1}, ${nameOf(player)}: the ${square(m)}. ${r ? LABEL[r.grade] : 'Not looked at yet'}.`);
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

  function renderNote() {
    note.replaceChildren();
    if (!key) { note.hidden = true; return; }
    note.hidden = false;
    const i = selected;
    if (!i) {
      const p = document.createElement('p');
      p.className = 'review-note-text';
      p.textContent = 'Start of the game. Step forward to see how good each move was.';
      note.append(p);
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
    head.append(badge, ' ', who, `: the ${square(m)}.`);
    note.append(head);
    if (!r) {
      const p = document.createElement('p');
      p.className = 'review-note-text';
      p.textContent = 'Still looking at this move…';
      note.append(p);
      return;
    }
    const { said, better } = explain(r, names, you);
    const p = document.createElement('p');
    p.className = 'review-note-text';
    p.textContent = said.join(' ');
    note.append(p);
    if (better) {
      const b = document.createElement('p');
      b.className = 'review-note-better';
      b.textContent = better;
      note.append(b);
    }
  }

  return {
    show(newKey, newMoves, newNames, viewer) {
      names = { X: newNames.X || 'X', O: newNames.O || 'O' };
      you = viewer || null;
      if (newKey === key) { renderSummary(); renderNote(); return; }
      job?.stop();
      key = newKey;
      moves = newMoves.map(({ board, cell }) => ({ board, cell }));
      results = [];
      finished = false;
      selected = null;
      panel.hidden = false;
      renderList();
      renderProgress();
      renderSummary();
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
        renderProgress();
        renderSummary();
        renderNote();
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
      renderNote();
    },
    hint(index) {
      if (!key || !index) return null;
      const r = results[index - 1];
      if (!r) return null;
      return { best: r.best, role: r.player, grade: r.grade };
    },
    hide() {
      job?.stop();
      job = null;
      key = null;
      results = [];
      panel.hidden = true;
      note.hidden = true;
    },
    get key() { return key; },
  };
}
