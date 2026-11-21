import { playableBoards, isLegalMove, winningLine } from './game.js';
import { POLL_INTERVAL_MS, HIDDEN_POLL_INTERVAL_MS } from './config.js?v=7';
import * as api from './api.js?v=9';
import { markSvg, strikeSvg } from './marks.js?v=1';
import * as hero from './hero.js?v=4';

const SESSION_KEY = 'utt-session';
const BASE_TITLE = document.title;
const WIDE_LAYOUT = '(min-width: 1000px)'; // keep in sync with css/style.css

// Current game, if any.
let session = null;   // { code, token, role }, or { code, watching: true, viewer } for a spectator
let state = null;     // public game state from the server
let pending = null;   // { board, cell } selected but not yet submitted
let busy = false;     // a submit is in flight
let pollTimer = null;
let polling = false;  // a poll request is in flight
let syncTag = '';     // `v` from the last poll reply, so unchanged polls are cheap
let lastChecked = null;
let lastHere = 0;     // when the host of an open game last told the server they're still waiting
const HERE_INTERVAL_MS = 60 * 1000;
let spectators = null; // how many people are watching, once the server has said
let lastCountAt = 0;  // when we last asked for that count (asked every COUNT_INTERVAL_MS, not every poll)
const COUNT_INTERVAL_MS = 10 * 1000;

// Chat
let chat = [];        // messages from the server
let outbox = [];      // messages I've sent that the server hasn't confirmed yet
let unread = 0;       // opponent messages that arrived while the tab was hidden
let localId = 0;

const $ = (sel) => document.querySelector(sel);

// ---------- screens ----------

function show(name) {
  for (const el of document.querySelectorAll('.screen')) {
    el.hidden = el.id !== `screen-${name}`;
  }
  document.querySelector('.app').classList.toggle('in-game', name === 'game');
  document.querySelector('.app').classList.toggle('watching', name === 'game' && Boolean(session?.watching));
  if (name === 'lobby') startLobby(); else stopLobby();
  if (name === 'home') hero.start(); else hero.stop();
  // On wide screens the how-to sits open beside the board during a game.
  if (name === 'game' && matchMedia(WIDE_LAYOUT).matches) document.querySelector('.rules').open = true;
}

function goHome() {
  stopPolling();
  session = null;
  state = null;
  pending = null;
  chat = [];
  outbox = [];
  syncTag = '';
  spectators = null;
  clearSession();
  show('home');
}

// ---------- session storage (survives a page refresh) ----------

function saveSession() {
  try { localStorage.setItem(SESSION_KEY, JSON.stringify(session)); } catch {}
}

function loadSession() {
  try { return JSON.parse(localStorage.getItem(SESSION_KEY)); } catch { return null; }
}

function clearSession() {
  try { localStorage.removeItem(SESSION_KEY); } catch {}
}

// ---------- start / join ----------

$('#start-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.currentTarget;
  const button = form.querySelector('[type=submit]');
  $('#start-error').textContent = '';
  button.disabled = true;
  try {
    const open = form.opponent.value === 'anyone';
    const { code, token, role, state: s } = await api.createGame(form.hostName.value, open ? '' : form.guestName.value, {
      open,
      side: form.side.value,
      watchable: form.watchable.checked,
    });
    enterGame({ code, token, role }, s);
    form.reset();
    updateStartForm();
  } catch (err) {
    $('#start-error').textContent = err.message;
  } finally {
    button.disabled = false;
  }
});

$('#join-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.currentTarget;
  const code = form.code.value.trim();
  const button = form.querySelector('[type=submit]');
  $('#join-error').textContent = '';
  if (!/^\d{6}$/.test(code)) {
    $('#join-error').textContent = 'Enter the 6-digit code you were sent.';
    return;
  }
  button.disabled = true;
  try {
    // An open game needs the joiner's name: look the game up first if that hasn't happened yet.
    if (inviteCode !== code) await showJoinInvite(code);
    const nameField = $('#join-name-field');
    if (!nameField.hidden && !form.name.value.trim()) {
      $('#join-error').textContent = 'Enter your name to join.';
      form.name.focus();
      return;
    }
    const { token, role, state: s } = await api.joinGame(code, nameField.hidden ? undefined : form.name.value);
    enterGame({ code, token, role }, s);
    form.reset();
    resetJoinInvite();
  } catch (err) {
    $('#join-error').textContent = err.status === 404 ? 'No game with that code. Check the digits.' : err.message;
  } finally {
    button.disabled = false;
  }
});

$('#join-form').code.addEventListener('input', (e) => {
  e.target.value = e.target.value.replace(/\D/g, '').slice(0, 6);
  // Once all six digits are in, show who the game is against (and ask for a name if it's open).
  const code = e.target.value;
  if (code.length === 6 && code !== inviteCode) showJoinInvite(code);
  else if (code.length < 6 && inviteCode) resetJoinInvite();
});

// ---------- start options ----------

function updateStartForm() {
  const form = $('#start-form');
  const anyone = form.opponent.value === 'anyone';
  $('#guest-name-field').hidden = anyone;
  form.guestName.required = !anyone;
  const side = form.side.value;
  const who = anyone ? 'your opponent' : (form.guestName.value.trim() || 'your opponent');
  const sideText = side === 'X' ? 'You play X and go first.'
    : side === 'O' ? `You play O, and ${who} plays X and goes first.`
    : 'X or O is picked at random when you create the game. X goes first.';
  const shareText = anyone
    ? 'Your game is listed in the lobby until someone joins. You also get a code you can send.'
    : `You'll get a 6-digit code to send to ${who}.`;
  $('#start-hint').textContent = `${sideText} ${shareText}`;
}
$('#start-form').addEventListener('input', updateStartForm);
$('#start-form').addEventListener('change', updateStartForm);

$('#go-start').addEventListener('click', () => { show('start'); $('#start-form').hostName.focus(); });
$('#go-join').addEventListener('click', () => { resetJoinInvite(); $('#join-form').reset(); show('join'); $('#join-form').code.focus(); });
$('#go-lobby').addEventListener('click', () => show('lobby'));
$('#lobby-start').addEventListener('click', () => { show('start'); $('#start-form').hostName.focus(); });
$('#home-link').addEventListener('click', () => { if (!session) show('home'); });
for (const b of document.querySelectorAll('[data-back]')) {
  b.addEventListener('click', () => {
    // Back from a join or start opened from the lobby goes back to the lobby.
    if (cameFromLobby && b.closest('#screen-join, #screen-start')) show('lobby');
    else show('home');
    cameFromLobby = false;
  });
}

$('#leave').addEventListener('click', () => {
  if (session?.watching) {
    stopPolling();
    api.stopWatching(session.code, session.viewer);
    session = null;
    state = null;
    syncTag = '';
    show('lobby');
    return;
  }
  if (state?.status === 'active') {
    const forfeit = state.players[opponentRole()].joined ? ' You will forfeit and your opponent wins.' : '';
    if (!confirm(`Leave this game?${forfeit} The game and chat are deleted.`)) return;
    api.deleteGame(session.code, session.token).catch(() => {});
  }
  goHome();
});

// "Copied ✓" for a moment, in green.
function flashCopied(button, label) {
  clearTimeout(button.copiedTimer);
  button.textContent = 'Copied ✓';
  button.classList.add('copied');
  button.copiedTimer = setTimeout(() => {
    button.textContent = label;
    button.classList.remove('copied');
  }, 1600);
}

$('#copy-code').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(session.code);
    flashCopied($('#copy-code'), 'Copy');
  } catch {
    $('#copy-code').textContent = 'Copy failed';
  }
});

// A link to join.html, which previews in messaging apps as an invitation and then opens
// the join form with this game's code filled in.
function joinLink() {
  return new URL(`join.html?code=${session.code}`, location.href).href;
}

$('#copy-link').addEventListener('click', async () => {
  const link = joinLink();
  try {
    await navigator.clipboard.writeText(link);
    flashCopied($('#copy-link'), 'Copy link');
  } catch {
    // Clipboard blocked: show the link so it can be copied by hand.
    window.prompt('Copy this link and send it to your opponent:', link);
  }
});

// ---------- game ----------

function enterGame(newSession, newState) {
  session = newSession;
  state = newState;
  pending = null;
  chat = [];
  outbox = [];
  syncTag = '';
  spectators = null;
  lastCountAt = 0;
  lastHere = Date.now(); // creating or joining counts as checking in
  cameFromLobby = false;
  if (!session.watching) saveSession();
  show('game');
  render();
  if (!session.watching) renderChat();
  schedulePolling(0);
}

// Spectate a game from the lobby: the board only, no chat, no moves.
async function watchGame(code) {
  $('#lobby-error').textContent = '';
  try {
    const viewer = randomId();
    const { state: s, v, spectators: n } = await api.watchGame(code, '', viewer);
    enterGame({ code, watching: true, viewer }, s);
    syncTag = v;
    lastCountAt = Date.now();
    if (typeof n === 'number') { spectators = n; renderSpectators(); }
  } catch (err) {
    $('#lobby-error').textContent = err.status === 404 ? 'That game just ended.' : err.message;
    refreshLobby();
  }
}

// A spectator's id, so the server can count each one once.
function randomId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
}

// Closing the tab while watching: stop counting this spectator straight away.
window.addEventListener('pagehide', () => {
  if (session?.watching && state?.status === 'active') api.stopWatching(session.code, session.viewer);
});

// The host of an open game is waiting for anyone to join (and so is listed in the lobby).
function waitingForAnyone() {
  return Boolean(session && !session.watching && state && state.open && state.status === 'active'
    && !state.players[opponentRole()].joined);
}

function isMyTurn() {
  return !session.watching && state.status === 'active' && state.turn === session.role;
}

function opponentRole() {
  return session.role === 'X' ? 'O' : 'X';
}

// Both players check GitHub (via the relay) every couple of seconds while the game
// is active: the waiting player for the opponent's move (or for them to join), and
// both of them for chat messages.
function needsPolling() {
  if (!state) return false;
  return state.status === 'active';
}

function schedulePolling(delay) {
  stopPolling();
  if (polling || !needsPolling()) return; // an in-flight poll reschedules itself
  const wait = delay ?? (document.hidden ? HIDDEN_POLL_INTERVAL_MS : POLL_INTERVAL_MS);
  pollTimer = setTimeout(poll, wait);
}

function stopPolling() {
  clearTimeout(pollTimer);
  pollTimer = null;
}

// Apply a poll reply: { unchanged } or { state?, chat?, v }.
function applyPoll(res) {
  if (typeof res.spectators === 'number' && res.spectators !== spectators) {
    spectators = res.spectators;
    renderSpectators();
  }
  if (res.unchanged) {
    syncTag = res.v;
    renderMeta();
    return;
  }
  let stateChanged = false;
  if (res.state) {
    // Ignore a reply that is older than what we already have (sent before our own move landed).
    if (res.state.moves.length < state.moves.length) return;
    stateChanged = JSON.stringify(res.state) !== JSON.stringify(state);
    state = res.state;
  }
  if (res.chat) mergeChat(res.chat);
  syncTag = res.v;
  if (stateChanged) render(); else renderMeta();
}

async function poll() {
  pollTimer = null;
  if (!session) return;
  polling = true;
  let keepGoing = true;
  try {
    const watching = session.watching;
    // Every COUNT_INTERVAL_MS, also ask how many are watching (a spectator: and say we still are).
    const count = Date.now() - lastCountAt >= COUNT_INTERVAL_MS;
    if (count) lastCountAt = Date.now();
    const res = await (watching
      ? api.watchGame(session.code, syncTag, count ? session.viewer : '')
      : api.getGame(session.code, syncTag, count));
    if (!session) return;
    lastChecked = new Date();
    $('#game-error').textContent = '';
    applyPoll(res);

    // Keep an open game listed in the lobby while its host is here.
    if (waitingForAnyone() && Date.now() - lastHere > HERE_INTERVAL_MS) {
      lastHere = Date.now();
      api.stillHere(session.code, session.token).catch(() => {});
    }

    if (watching && state.status === 'finished') {
      keepGoing = false; // the players' pages clean up; a spectator just stops checking
    } else if (state.status === 'finished') {
      // We watched the game end: we're the last one who needs the folder, so remove it.
      api.deleteGame(session.code, session.token).catch(() => {});
      clearSession();
      renderChat();
      keepGoing = false;
    }
  } catch (err) {
    if (err.status === 404 || (err.status === 403 && session.watching)) {
      // The other player left (which deletes the game), or it expired.
      state.status = 'gone';
      if (!session.watching) clearSession();
      render();
      keepGoing = false;
    } else {
      $('#game-error').textContent = `${err.message} Retrying…`;
    }
  } finally {
    polling = false;
  }
  if (keepGoing) schedulePolling();
}

// Check straight away when the tab comes back into view.
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  unread = 0;
  updateTitle();
  if (session) schedulePolling(0);
  if (lobbyActive) refreshLobby();
});

async function submitMove() {
  if (!pending || busy) return;
  busy = true;
  render();
  try {
    const { state: s } = await api.sendMove(session.code, session.token, pending.board, pending.cell);
    state = s;
    pending = null;
    $('#game-error').textContent = '';
    if (state.status === 'finished') {
      // Leave the folder for the opponent to see the result; they delete it.
      clearSession();
    }
  } catch (err) {
    $('#game-error').textContent = err.message;
    // Someone else's change got in first, reload the real state.
    if (err.status === 409) {
      try { state = (await api.getGame(session.code)).state; pending = null; } catch {}
    }
  } finally {
    busy = false;
    render();
    schedulePolling();
  }
}

$('#submit-move').addEventListener('click', submitMove);
$('#clear-move').addEventListener('click', () => { pending = null; render(); });

$('#board').addEventListener('click', (e) => {
  const cellEl = e.target.closest('.cell');
  if (!cellEl || !isMyTurn() || busy) return;
  const board = Number(cellEl.dataset.board);
  const cell = Number(cellEl.dataset.cell);
  if (!isLegalMove(state, board, cell)) return;
  pending = pending && pending.board === board && pending.cell === cell ? null : { board, cell };
  render();
});

// ---------- rendering ----------

function render() {
  if (!state || !session) return;
  const me = session.role;
  const them = opponentRole();
  const myTurn = isMyTurn();

  const watching = Boolean(session.watching);

  // Share box: host sees the code until the opponent joins.
  $('#share').hidden = watching || !(!state.players[them].joined && state.status === 'active');
  $('#share-code').textContent = session.code;
  if (state.open) {
    $('#share-label').textContent = 'Listed in the lobby. You can also send this code';
  } else {
    $('#share-label').textContent = 'Send this code to ';
    const name = document.createElement('span');
    name.id = 'share-name';
    name.textContent = state.players[them].name;
    $('#share-label').append(name);
  }
  $('#chat').hidden = watching;
  renderSpectators();

  for (const role of ['X', 'O']) {
    const el = $(`#player-${role}`);
    el.querySelector('.pname').innerHTML = '';
    el.querySelector('.pname').append(state.players[role].name || 'Open seat');
    if (role === me) {
      const you = document.createElement('span');
      you.className = 'you';
      you.textContent = ' (you)';
      el.querySelector('.pname').append(you);
    }
    el.classList.toggle('turn', state.status === 'active' && state.turn === role);
  }

  $('#status').textContent = statusText(me, them, myTurn);
  renderResult(me);

  renderBoard(myTurn);

  $('#submit-move').disabled = !pending || busy || !myTurn;
  $('#submit-move').textContent = busy ? 'Submitting…' : 'Submit move';
  $('#clear-move').disabled = !pending || busy;
  document.querySelector('.actions').hidden = watching || state.status !== 'active';
  $('#leave').textContent = watching ? 'Back to lobby' : state.status === 'active' ? 'Leave game' : 'Back to home';
  updateChatEnabled();

  renderMeta();
}

// When the game ends, the status line becomes a banner in the result's colour, and a win
// (or, for a spectator, any win) gets confetti. Only when we see it end, not on a reload.
let lastStatus = null;
function renderResult(me) {
  const el = $('#status');
  let result = '';
  // 'gone': the opponent left (so we won), or the game was closed before anyone joined.
  const winner = state.status === 'finished' ? state.winner
    : state.status === 'gone' && !session.watching && state.players[opponentRole()].joined ? me : null;
  if (winner === 'draw') result = 'draw';
  else if (winner && session.watching) result = `win-${winner}`;
  else if (winner) result = winner === me ? `win-${me}` : `lose-${winner}`;
  el.className = result ? `status result result-${result}` : 'status';
  const key = `${session.code}:${state.status}`;
  if (lastStatus && lastStatus !== key && lastStatus.startsWith(`${session.code}:active`) && result.startsWith('win')) {
    confetti(result.slice(4));
  }
  lastStatus = key;
}

function confetti(winner) {
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const layer = document.createElement('div');
  layer.className = 'confetti';
  layer.setAttribute('aria-hidden', 'true');
  const colours = winner === 'O' ? ['var(--o)', 'var(--o)', 'var(--play)', 'var(--x)'] : ['var(--x)', 'var(--x)', 'var(--play)', 'var(--o)'];
  for (let i = 0; i < 90; i++) {
    const bit = document.createElement('i');
    bit.style.left = `${Math.random() * 100}%`;
    bit.style.background = colours[i % colours.length];
    bit.style.setProperty('--drift', `${(Math.random() - 0.5) * 200}px`);
    bit.style.setProperty('--spin', `${(Math.random() * 2 + 1) * 360 * (Math.random() < 0.5 ? -1 : 1)}deg`);
    bit.style.animationDelay = `${Math.random() * 400}ms`;
    bit.style.animationDuration = `${1800 + Math.random() * 1400}ms`;
    if (i % 3 === 0) bit.style.borderRadius = '50%';
    layer.append(bit);
  }
  document.body.append(layer);
  setTimeout(() => layer.remove(), 4000);
}

function statusText(me, them, myTurn) {
  if (session.watching) return watchStatusText();
  const themName = state.players[them].name || 'your opponent';
  if (state.status === 'gone' && !state.players[them].joined) return 'This game was closed.';
  if (state.status === 'gone') return `${themName} left the game, so you won. The game and chat were deleted.`;
  if (state.status === 'finished') {
    if (state.forfeitedBy) {
      const left = state.players[state.forfeitedBy].name;
      return state.forfeitedBy === me ? 'You left the game, so you lost.' : `${left} left the game, so you won! 🎉`;
    }
    if (state.winner === 'draw') return "It's a draw. No moves left.";
    return state.winner === me ? 'You won! 🎉' : `${state.players[state.winner].name} won.`;
  }
  if (myTurn) {
    if (pending) return 'Press Submit to play your move.';
    return state.nextBoard === null ? 'Your turn. Play in any open board.' : 'Your turn. Play in the highlighted board.';
  }
  if (!state.players[them].joined) return state.open ? 'Waiting for someone to join from the lobby…' : `Waiting for ${themName} to join…`;
  return `Waiting for ${themName} to move…`;
}

// What a spectator sees above the board.
function watchStatusText() {
  const name = (role) => state.players[role].name;
  if (state.status === 'gone') return 'This game has ended.';
  if (state.status === 'finished') {
    if (state.forfeitedBy) return `${name(state.forfeitedBy)} left the game, so ${name(state.winner)} won.`;
    if (state.winner === 'draw') return "It's a draw. No moves left.";
    return `${name(state.winner)} won! 🎉`;
  }
  return `${name(state.turn)}'s turn (${state.turn})`;
}

// "Number of Spectators: n", under the chat (or, for a spectator, beside the board).
// Only games people can watch have spectators, so private games don't show it.
function renderSpectators() {
  $('#spectators').hidden = !state || !state.watchable || spectators === null;
  $('#spectator-count').textContent = spectators ?? 0;
}

function renderMeta() {
  const parts = [session.watching ? `Watching game ${session.code}` : `Game ${session.code}`];
  if (needsPolling() && lastChecked) {
    parts.push(`checked ${lastChecked.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' })}`);
  }
  $('#meta').textContent = parts.join(' · ');
}

// ---------- marks (drawn as SVG, not letters) ----------

// Marks and wins animate in once, when they first appear. render() rebuilds the board often
// (every poll that changes something, every click), so remember when each thing appeared and
// carry on its animation from there instead of restarting it.
const ANIM_MS = 1300;
const appearedAt = new Map(); // key -> time it first showed up
let animGame = null;          // which game `appearedAt` belongs to

function animate(el, key, seen, now, firstRender) {
  seen.add(key);
  if (!appearedAt.has(key)) appearedAt.set(key, firstRender ? 0 : now);
  const elapsed = now - appearedAt.get(key);
  if (elapsed < ANIM_MS) {
    el.classList.add('animate');
    el.style.setProperty('--since', `${-elapsed}ms`);
  }
}

// The dashed outline that runs around a selected square (styled in css/style.css, .ants).
// The board is redrawn often; starting the animation at the right point in its cycle keeps the
// dashes moving smoothly instead of jumping back each time.
const ANTS_CYCLE_MS = 850; // keep in sync with .ants rect in css/style.css
function antsSvg() {
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('class', 'ants');
  svg.setAttribute('aria-hidden', 'true');
  const rect = document.createElementNS(NS, 'rect');
  for (const [k, v] of Object.entries({ width: '100%', height: '100%', rx: 2, pathLength: 100 })) rect.setAttribute(k, v);
  rect.style.animationDelay = `-${Math.round(performance.now() % ANTS_CYCLE_MS)}ms`;
  svg.append(rect);
  return svg;
}

function renderBoard(myTurn) {
  const boardEl = $('#board');
  boardEl.innerHTML = '';
  const playable = myTurn ? playableBoards(state) : [];
  const last = state.moves[state.moves.length - 1];
  const bigLine = winningLine(state.boardWinners) || [];

  // Whatever is on the board when a game is first shown doesn't animate.
  const gameKey = `${session.code}:${session.role || 'watch'}`;
  const firstRender = animGame !== gameKey;
  if (firstRender) { appearedAt.clear(); animGame = gameKey; }
  const now = performance.now();
  const seen = new Set();

  for (let b = 0; b < 9; b++) {
    const small = document.createElement('div');
    small.className = 'small-board';
    small.setAttribute('role', 'group');
    small.setAttribute('aria-label', `Board ${b + 1}`);
    if (playable.includes(b) && !busy) small.classList.add('playable');
    if (bigLine.includes(b)) small.classList.add('won-line');
    const owner = state.boardWinners[b];
    if (owner) small.classList.add('won', `won-${owner}`);

    for (let c = 0; c < 9; c++) {
      const cell = document.createElement('button');
      cell.type = 'button';
      cell.className = 'cell';
      cell.dataset.board = b;
      cell.dataset.cell = c;
      const value = state.boards[b][c];
      const legal = playable.includes(b) && !value && !busy;
      if (value) {
        const mark = markSvg(value, false);
        animate(mark, `m${b}.${c}${value}`, seen, now, firstRender);
        cell.append(mark);
        cell.classList.add(value, 'filled');
        if (last && last.board === b && last.cell === c) cell.classList.add('last');
      } else if (myTurn && pending && pending.board === b && pending.cell === c) {
        const mark = markSvg(session.role, false);
        animate(mark, `m${b}.${c}${session.role}`, seen, now, firstRender);
        cell.append(mark, antsSvg());
        cell.classList.add(session.role, 'pending');
      } else if (legal) {
        // A faint preview of your mark, shown on hover.
        const ghost = markSvg(session.role, false);
        ghost.classList.add('ghost');
        cell.classList.add(session.role);
        cell.append(ghost);
      }
      cell.tabIndex = legal ? 0 : -1;
      cell.setAttribute('aria-label', `Board ${b + 1}, square ${c + 1}: ${value || 'empty'}`);
      small.append(cell);
    }

    if (owner) {
      const smallLine = owner === 'D' ? null : winningLine(state.boards[b]);
      if (smallLine) {
        const strike = strikeSvg(smallLine, owner, 'strike-small');
        animate(strike, `s${b}`, seen, now, firstRender);
        small.append(strike);
      }
      const overlay = document.createElement('div');
      overlay.className = `board-owner ${owner}`;
      if (owner === 'D') overlay.textContent = 'Draw';
      else overlay.append(markSvg(owner));
      animate(overlay, `w${b}`, seen, now, firstRender);
      small.append(overlay);
    }
    boardEl.append(small);
  }

  if (bigLine.length) {
    const strike = strikeSvg(bigLine, state.boardWinners[bigLine[0]], 'strike-big');
    animate(strike, 'big', seen, now, firstRender);
    boardEl.append(strike);
  }

  // Forget things that are no longer on the board (a selected square that was cleared), so
  // they animate again if they come back.
  for (const key of appearedAt.keys()) if (!seen.has(key)) appearedAt.delete(key);
}

// ---------- chat ----------

function updateTitle() {
  document.title = unread ? `(${unread}) ${BASE_TITLE}` : BASE_TITLE;
}

// `list` is the server's full message list.
function mergeChat(list) {
  const known = chat.length ? chat[chat.length - 1].id : 0;
  const fresh = list.filter((m) => m.id > known && m.from !== session.role);
  chat = list;
  if (fresh.length && document.hidden) {
    unread += fresh.length;
    updateTitle();
  }
  renderChat();
}

function renderChat() {
  const log = $('#chat-log');
  const nearBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
  const previousTop = log.scrollTop;

  // Don't show a sent message twice while its confirmation is still on the way.
  const lastId = chat.length ? chat[chat.length - 1].id : 0;
  const waiting = outbox.filter((o) => !chat.some((m) => m.id > o.afterId && m.from === o.from && m.text === o.text));

  log.innerHTML = '';
  const all = [...chat, ...waiting];
  if (!all.length) {
    const empty = document.createElement('li');
    empty.className = 'chat-empty';
    empty.textContent = 'Say hi to your opponent.';
    log.append(empty);
  }
  all.forEach((m, i) => {
    const mine = session && m.from === session.role;
    // Consecutive messages from the same person share one name label.
    const continued = i > 0 && all[i - 1].from === m.from;
    const li = document.createElement('li');
    li.className = `msg from-${m.from}${mine ? ' mine' : ''}${m.pending ? ' sending' : ''}${continued ? ' continued' : ''}`;
    if (!continued) {
      const name = document.createElement('div');
      name.className = 'msg-name';
      name.textContent = state ? state.players[m.from].name : m.from;
      li.append(name);
    }
    const text = document.createElement('p');
    text.className = 'msg-text';
    text.textContent = m.text;
    li.append(text);
    log.append(li);
  });
  if (nearBottom || waiting.length || lastId === 0) log.scrollTop = log.scrollHeight;
  else log.scrollTop = previousTop;

  updateChatEnabled();
}

// Chat closes when the game ends.
function updateChatEnabled() {
  const open = Boolean(state && state.status === 'active');
  $('#chat-input').disabled = !open;
  $('#chat-input').placeholder = open ? 'Message…' : 'Game over';
  $('#chat-form button').disabled = !open;
}

$('#chat-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = $('#chat-input');
  const text = input.value.trim();
  if (text.toUpperCase() === SECRET_PHRASE) {
    input.value = '';
    openRepoLinks();
    return;
  }
  if (!text || !session || state?.status !== 'active') return;
  input.value = '';
  $('#chat-error').textContent = '';

  const local = {
    id: `local-${++localId}`,
    from: session.role,
    text,
    pending: true,
    afterId: chat.length ? chat[chat.length - 1].id : 0,
  };
  outbox.push(local);
  renderChat();
  try {
    const { chat: list } = await api.sendChat(session.code, session.token, text);
    outbox = outbox.filter((m) => m !== local);
    mergeChat(list);
  } catch (err) {
    outbox = outbox.filter((m) => m !== local);
    input.value = text;
    $('#chat-error').textContent = err.message;
    renderChat();
  }
});

// Typing the phrase into the chat box opens the GitHub pages that list every live game and
// chat (nothing is sent to the opponent). It only opens public links.
const SECRET_PHRASE = 'SHOW ME EVERYTHING';
const REPO_URL = 'https://github.com/mderdzak/ultimate-triple-t';
const REPO_LINKS = [
  ['All branches', `${REPO_URL}/branches/all`],
  ['Games', `${REPO_URL}/branches/all?query=game-`],
  ['Chats', `${REPO_URL}/branches/all?query=chat-`],
];

function openRepoLinks() {
  const box = $('#chat-links');
  box.textContent = '';
  // Browsers often only allow one new tab per click, so offer links for any that were blocked.
  const blocked = REPO_LINKS.filter(([, url]) => {
    const w = window.open(url, '_blank');
    if (w) w.opener = null;
    return !w;
  });
  if (!blocked.length) { box.hidden = true; return; }
  box.append('Your browser blocked some tabs: ');
  blocked.forEach(([label, url], i) => {
    if (i) box.append(' · ');
    const a = document.createElement('a');
    a.href = url;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.textContent = label;
    box.append(a);
  });
  box.hidden = false;
}

// ---------- join link invite ----------

// When the join form is opened from a link, look the game up and show who it's against.
let inviteCode = null;

function resetJoinInvite() {
  inviteCode = null;
  $('#join-name-field').hidden = true;
  $('#join-title').textContent = 'Join a game';
  $('#join-details').hidden = true;
  $('#join-details').textContent = '';
  $('#join-error').textContent = '';
}

async function showJoinInvite(code) {
  inviteCode = code;
  let s;
  try {
    ({ state: s } = await api.getGame(code));
  } catch (err) {
    if (inviteCode !== code) return;
    if (err.status === 404) $('#join-error').textContent = 'This game has ended or the link is wrong.';
    return; // Otherwise keep the plain join form; pressing Join will report any problem.
  }
  if (inviteCode !== code || !s) return;
  const hostRole = s.host === 'O' ? 'O' : 'X';
  const guestRole = hostRole === 'X' ? 'O' : 'X';
  const host = s.players[hostRole].name;
  $('#join-title').textContent = `Play against ${host}`;
  renderJoinDetails(s, hostRole, guestRole);
  $('#join-error').textContent = '';
  if (s.status !== 'active') $('#join-error').textContent = 'This game is already over.';
  else if (s.players[guestRole].joined) $('#join-error').textContent = 'Someone already joined this game.';
  else if (s.open) {
    $('#join-name-field').hidden = false;
    $('#join-form').name.focus();
  }
}

// The box on the join screen: who invited you, both sides, and whether others can watch.
function renderJoinDetails(s, hostRole, guestRole) {
  const box = $('#join-details');
  box.textContent = '';
  const line = (className, ...parts) => {
    const el = document.createElement('div');
    el.className = className;
    el.append(...parts);
    box.append(el);
    return el;
  };
  const bold = (text) => {
    const b = document.createElement('strong');
    b.textContent = text;
    return b;
  };
  const side = (role, name) => {
    const el = document.createElement('div');
    el.className = `jd-side side-${role}`;
    const mark = document.createElement('span');
    mark.className = `jd-mark mark mark-${role}`;
    mark.append(markSvg(role));
    const who = document.createElement('span');
    who.className = 'jd-name';
    who.textContent = name;
    const note = document.createElement('span');
    note.className = 'jd-note';
    const verb = name === 'You' ? 'go' : 'goes';
    note.textContent = `${verb} ${role === 'X' ? 'first' : 'second'}`;
    el.append(mark, who, note);
    return el;
  };

  const host = s.players[hostRole].name;
  if (s.open) line('jd-who', bold(host), ' is looking for an opponent');
  else line('jd-who', bold(host), ' invited you to play');

  const sides = [side(hostRole, host), side(guestRole, 'You')];
  if (hostRole === 'O') sides.reverse(); // X on the left
  const vs = document.createElement('span');
  vs.className = 'vs';
  vs.textContent = 'vs';
  line('jd-sides', sides[0], vs, sides[1]);

  line('jd-visibility', s.watchable
    ? 'Public: anyone can watch from the lobby (not the chat)'
    : 'Private: nobody else can watch');
  box.hidden = false;
}

// ---------- lobby ----------

const LOBBY_INTERVAL_MS = 10 * 1000;
let lobbyTimer = null;
let lobbyActive = false;
let lobbyRun = 0;     // so only the latest refresh schedules the next one
let cameFromLobby = false;

function startLobby() {
  if (lobbyActive) return;
  lobbyActive = true;
  refreshLobby();
}

function stopLobby() {
  lobbyActive = false;
  clearTimeout(lobbyTimer);
  lobbyTimer = null;
}

async function refreshLobby() {
  clearTimeout(lobbyTimer);
  lobbyTimer = null;
  if (!lobbyActive) return;
  const run = ++lobbyRun;
  try {
    const lobby = await api.getLobby();
    if (!lobbyActive || run !== lobbyRun) return;
    $('#lobby-error').textContent = '';
    renderLobby(lobby);
    $('#lobby-meta').textContent = `Updated ${new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' })}`;
  } catch (err) {
    if (!lobbyActive || run !== lobbyRun) return;
    $('#lobby-error').textContent = `${err.message} Retrying…`;
  }
  if (lobbyActive && run === lobbyRun && !document.hidden) lobbyTimer = setTimeout(refreshLobby, LOBBY_INTERVAL_MS);
}

function lobbyItem(namesEl, metaText, buttonText, primary, onClick) {
  const li = document.createElement('li');
  li.className = 'lobby-item';
  const info = document.createElement('div');
  const meta = document.createElement('div');
  meta.className = 'meta';
  meta.textContent = metaText;
  info.append(namesEl, meta);
  const button = document.createElement('button');
  button.type = 'button';
  button.className = `btn btn-small${primary ? ' btn-primary' : ''}`;
  button.textContent = buttonText;
  button.addEventListener('click', onClick);
  li.append(info, button);
  return li;
}

function nameWithMark(name, role) {
  const span = document.createElement('span');
  const mark = document.createElement('span');
  mark.className = `mark mark-${role}`;
  mark.append(markSvg(role));
  span.append(name, ' ', mark);
  return span;
}

function minutesAgo(iso) {
  const min = Math.floor((Date.now() - Date.parse(iso)) / 60000);
  return min < 1 ? 'just now' : `${min} min`;
}

function renderLobby({ open, live }) {
  const openList = $('#lobby-open');
  openList.innerHTML = '';
  for (const g of open) {
    const names = document.createElement('div');
    names.className = 'lobby-names';
    names.append(nameWithMark(g.hostName, g.hostRole));
    const you = g.hostRole === 'X' ? 'O' : 'X';
    const meta = `You'd play ${you}${you === 'X' ? ' and go first' : ''} · waiting ${minutesAgo(g.createdAt)}`;
    openList.append(lobbyItem(names, meta, 'Play', true, () => {
      cameFromLobby = true;
      resetJoinInvite();
      $('#join-form').reset();
      show('join');
      $('#join-form').code.value = g.code;
      showJoinInvite(g.code);
    }));
  }
  if (!open.length) openList.append(emptyItem('Nobody is waiting right now. Start a game and pick “Anyone” to be listed here.'));

  const liveList = $('#lobby-live');
  liveList.innerHTML = '';
  for (const g of live) {
    const names = document.createElement('div');
    names.className = 'lobby-names';
    const vs = document.createElement('span');
    vs.className = 'vs';
    vs.textContent = 'vs';
    names.append(nameWithMark(g.X, 'X'), ' ', vs, ' ', nameWithMark(g.O, 'O'));
    const meta = `${g.moves} move${g.moves === 1 ? '' : 's'} · ${g[g.turn]}'s turn`;
    liveList.append(lobbyItem(names, meta, 'Watch', false, () => watchGame(g.code)));
  }
  if (!live.length) liveList.append(emptyItem('No games to watch right now.'));
}

function emptyItem(text) {
  const li = document.createElement('li');
  li.className = 'lobby-empty';
  li.textContent = text;
  return li;
}

// ---------- how to play: smooth open and close ----------

// The box grows and shrinks to its new height instead of snapping. The easing speeds up at
// the start and slows down at the end, so it feels like a real drawer. Clicking again while it
// moves turns it around from wherever it is.
const RULES_MS = 600;
const RULES_EASE = 'cubic-bezier(0.65, 0, 0.35, 1)'; // keep in sync with the arrow in css/style.css

function smoothRules(details) {
  const summary = details.querySelector('summary');
  let anim = null;
  summary.addEventListener('click', (e) => {
    if (!details.animate || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    e.preventDefault();
    const closing = details.open && !details.classList.contains('closing');
    const from = details.getBoundingClientRect().height; // where it is now, even mid-move
    if (anim) anim.cancel();
    details.style.overflow = 'hidden';
    let to;
    if (closing) {
      details.classList.add('closing'); // turns the arrow back now; [open] stays until the end
      const cs = getComputedStyle(details);
      to = summary.getBoundingClientRect().height
        + parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom)
        + parseFloat(cs.borderTopWidth) + parseFloat(cs.borderBottomWidth);
    } else {
      details.classList.remove('closing');
      details.open = true;
      to = details.getBoundingClientRect().height;
    }
    anim = details.animate({ height: [`${from}px`, `${to}px`] }, { duration: RULES_MS, easing: RULES_EASE });
    anim.onfinish = () => {
      anim = null;
      if (closing) details.open = false;
      details.classList.remove('closing');
      details.style.overflow = '';
    };
  });
}
smoothRules(document.querySelector('.rules'));

// ---------- startup ----------

async function resume() {
  const saved = loadSession();
  if (!saved?.code || !saved?.token) return show('home');
  try {
    const { state: s } = await api.getGame(saved.code);
    enterGame(saved, s);
  } catch {
    clearSession();
    show('home');
  }
}

updateStartForm();

// A link like ?join=123456 opens straight to the join form.
const joinParam = new URLSearchParams(location.search).get('join');
if (joinParam && /^\d{6}$/.test(joinParam)) {
  clearSession();
  show('join');
  $('#join-form').code.value = joinParam;
  showJoinInvite(joinParam);
} else {
  resume();
}
