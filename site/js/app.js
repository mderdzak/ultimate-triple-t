import { playableBoards, isLegalMove, winningLine, newBoardState, applyMove } from './game.js';
import * as api from './api.js?v=15'; // same URL as in social.js, so both share one sign-in
import * as social from './social.js?v=8';
import { initPwa } from './pwa.js?v=4';
import { initInstall } from './install.js?v=1';
import { avatarEl } from './avatars.js?v=2';
import { markSvg, strikeSvg } from './marks.js?v=2';
import * as hero from './hero.js?v=9';

const SESSION_KEY = 'utt-session';
const BASE_TITLE = document.title;
const WIDE_LAYOUT = '(min-width: 1000px)'; // keep in sync with css/style.css
const RULES_SCREENS = ['home', 'game']; // where "How to play" is shown

// Current game, if any.
let session = null;   // { code, token, role }, or { code, watching: true } for a spectator
let state = null;     // public game state from the server
let pending = null;   // { board, cell } selected but not yet submitted
let busy = false;     // a submit is in flight
let live = null;      // the game's live connection (api.connect)
let connection = 'connecting'; // 'live' | 'connecting'
let spectators = null; // how many people are watching, once the server has said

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
  social.onShow(name);
  // How to play: on the home screen (where new players start) and beside the game. Elsewhere
  // (start, join, lobby, friends, account...) it's only clutter.
  document.querySelector('.rules').hidden = !RULES_SCREENS.includes(name);
  // On wide screens the how-to sits open beside the board during a game.
  if (name === 'game' && matchMedia(WIDE_LAYOUT).matches) document.querySelector('.rules').open = true;
}

function goHome() {
  disconnect();
  session = null;
  state = null;
  pending = null;
  chat = [];
  outbox = [];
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
    // Signed in and the opponent is a friend: they get an invitation, and only they can join.
    const friend = !open && social.signedIn() ? social.friendNamed(form.guestName.value) : null;
    const { code, token, role, state: s } = await api.createGame(form.hostName.value, open ? '' : form.guestName.value, {
      open,
      side: form.side.value,
      watchable: form.watchable.checked,
      rated: social.signedIn() ? form.rated.checked : undefined,
      friend: friend ? friend.username : undefined,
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
  // Signed in: you play under your username.
  const me = social.user();
  const signedIn = social.signedIn();
  $('#host-name-field').hidden = signedIn;
  $('#rated-field').hidden = !signedIn;
  form.hostName.required = !signedIn;
  const rated = signedIn && form.rated.checked;
  $('#playing-as').hidden = !signedIn;
  if (signedIn) {
    $('#playing-as').textContent = '';
    const b = document.createElement('strong');
    b.textContent = me.username;
    $('#playing-as').append('Playing as ', b, ' ', ratingPill(me.rating));
  }
  const friend = !anyone && signedIn ? social.friendNamed(form.guestName.value) : null;
  const side = form.side.value;
  const who = anyone ? 'your opponent' : (friend?.username || form.guestName.value.trim() || 'your opponent');
  const sideText = side === 'X' ? 'You play X and go first.'
    : side === 'O' ? `You play O, and ${who} plays X and goes first.`
    : 'X or O is picked at random when your opponent joins. X goes first.';
  const shareText = anyone
    ? `Your game is listed in the lobby until someone joins. You also get a code you can send.${rated ? ' Rated if they are logged in.' : ''}`
    : friend
      ? `${friend.username} gets an invitation in their messages. Only they can join${rated ? ', and the game is rated' : ''}.`
      : `You'll get a 6-digit code to send to ${who}.${rated ? ' Rated if they are logged in.' : ''}`;
  $('#start-hint').textContent = `${sideText} ${shareText}`;
}

// A small rounded rating next to a name.
function ratingPill(rating) {
  const pill = document.createElement('span');
  pill.className = 'rating-pill';
  pill.textContent = rating;
  pill.title = 'Rating';
  return pill;
}

// Open the start form to play a friend (from the friends list or a conversation).
function playFriend(username) {
  if (inGame()) {
    alert('Finish or leave your current game first.');
    return;
  }
  const form = $('#start-form');
  form.reset();
  form.opponent.value = 'friend';
  form.guestName.value = username;
  cameFrom = 'friends';
  updateStartForm();
  show('start');
}

// Playing (not watching) a game that isn't over.
function inGame() {
  return Boolean(session && !session.watching && state && state.status === 'active');
}

// Join the game a friend invited you to (from a message or a notification).
async function joinInvite(code) {
  if (session && session.code === code && !session.watching) { show('game'); return; }
  if (inGame()) throw new api.ApiError(409, 'Finish or leave your current game first.');
  const { token, role, state: s } = await api.joinGame(code);
  enterGame({ code, token, role }, s);
}
$('#start-form').addEventListener('input', updateStartForm);
$('#start-form').addEventListener('change', updateStartForm);

function openStart() {
  show('start');
  updateStartForm();
  const form = $('#start-form');
  (social.signedIn() ? form.guestName : form.hostName).focus();
}

$('#go-start').addEventListener('click', () => { cameFrom = null; openStart(); });
$('#go-join').addEventListener('click', () => { cameFrom = null; resetJoinInvite(); $('#join-form').reset(); show('join'); $('#join-form').code.focus(); });
$('#go-lobby').addEventListener('click', () => show('lobby'));
$('#lobby-start').addEventListener('click', () => { cameFrom = 'lobby'; openStart(); });
// The title goes home, or back to the game while one is on.
$('#home-link').addEventListener('click', () => { if (session) show('game'); else show('home'); });
for (const b of document.querySelectorAll('[data-back]')) {
  b.addEventListener('click', () => {
    // Back from a join or start opened from the lobby (or friends) goes back there.
    if (cameFrom && b.closest('#screen-join, #screen-start')) show(cameFrom);
    else show('home');
    cameFrom = null;
  });
}

$('#leave').addEventListener('click', () => {
  if (session?.watching) {
    disconnect();
    session = null;
    state = null;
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

// "Copied" for a few seconds, filled in the colour of the button's outline.
function flashCopied(button, label) {
  clearTimeout(button.copiedTimer);
  button.textContent = 'Copied';
  button.classList.add('copied');
  button.copiedTimer = setTimeout(() => {
    button.textContent = label;
    button.classList.remove('copied');
  }, 3000);
}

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
  disconnect();
  session = newSession;
  state = newState;
  pending = null;
  chat = [];
  outbox = [];
  spectators = null;
  cameFrom = null;
  if (!session.watching) saveSession();
  show('game');
  render();
  if (!session.watching) renderChat();
  if (state.status === 'active') connectGame();
}

// Spectate a game from the lobby: the board only, no chat, no moves.
async function watchGame(code) {
  $('#lobby-error').textContent = '';
  try {
    const { state: s } = await api.getGame(code);
    if (!s.watchable) throw new api.ApiError(403, 'This game is private.');
    enterGame({ code, watching: true }, s);
  } catch (err) {
    $('#lobby-error').textContent = err.status === 404 ? 'That game just ended.' : err.message;
  }
}

// The host of an open game is waiting for anyone to join (and so is listed in the lobby).
function waitingForAnyone() {
  return Boolean(session && !session.watching && state && state.open && state.status === 'active'
    && !state.players[opponentRole()].joined);
}

function isMyTurn() {
  // Random sides that aren't picked yet (the opponent hasn't joined): nobody's turn.
  return !session.watching && state.status === 'active' && !state.sidePending && state.turn === session.role;
}

function opponentRole() {
  return session.role === 'X' ? 'O' : 'X';
}

// ---------- live connection ----------

// While a game is on, the page keeps a connection to it open: the server pushes each move, chat
// message and spectator count the moment it happens, and moves and messages go up the same way.
function connectGame() {
  const path = session.watching ? api.spectatorPath(session.code) : api.playerPath(session.code, session.token);
  live = api.connect(path, {
    message: onServerMessage,
    status(s) {
      connection = s;
      renderMeta();
    },
    closed() {
      live = null;
      if (state && state.status === 'finished') return; // it was over anyway
      // The game no longer exists (expired, or the other player left before joining), or we
      // aren't allowed in (a spectator of a game that's private).
      state = { ...state, status: 'gone' };
      if (!session.watching) clearSession();
      render();
    },
  });
}

function disconnect() {
  if (live) live.close();
  live = null;
  connection = 'connecting';
}

function onServerMessage(msg) {
  if (!session) return;
  if (typeof msg.spectators === 'number' && msg.spectators !== spectators) {
    spectators = msg.spectators;
    renderSpectators();
  }
  // Which side we're on (random sides are only picked when the opponent joins).
  if (typeof msg.you === 'string' && !session.watching && msg.you !== session.role && (msg.you === 'X' || msg.you === 'O')) {
    session.role = msg.you;
    saveSession();
  }
  if (msg.chat && !session.watching) mergeChat(msg.chat);
  if (msg.state) applyState(msg.state);
}

function applyState(next) {
  // Ignore anything older than what we already have.
  if (state && next.moves.length < state.moves.length) return;
  if (JSON.stringify(next) === JSON.stringify(state)) return;
  state = next;
  if (pending && (!isMyTurn() || state.boards[pending.board][pending.cell])) pending = null;
  if (state.status === 'finished') gameOver();
  render();
}

// The game ended: nothing more to wait for. The server deletes it shortly after.
function gameOver() {
  if (!session.watching) clearSession();
  disconnect();
  renderChat();
}

// Back to the tab: reconnect straight away if the connection dropped meanwhile.
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  unread = 0;
  updateTitle();
  if (live) live.reconnectNow();
  if (lobbyLive) lobbyLive.reconnectNow();
});

async function submitMove() {
  if (!pending || busy || !live) return;
  busy = true;
  render();
  try {
    const { state: s } = await live.send({ type: 'move', board: pending.board, cell: pending.cell });
    pending = null;
    $('#game-error').textContent = '';
    applyState(s);
  } catch (err) {
    // A move that ends the game: the final state arrives first and closes the connection, so the
    // reply never comes. Nothing went wrong.
    if (state?.status === 'active') $('#game-error').textContent = err.message;
  } finally {
    busy = false;
    render();
  }
}

$('#submit-move').addEventListener('click', submitMove);

// ---------- keyboard: arrow keys pick a square, Enter plays it ----------

const KEY_DIRS = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] };

// Where a square sits on the whole 9 × 9 grid: [row, column].
const gridPos = ({ board, cell }) => [Math.floor(board / 3) * 3 + Math.floor(cell / 3), (board % 3) * 3 + (cell % 3)];

function legalCells() {
  const out = [];
  for (const board of playableBoards(state)) {
    for (let cell = 0; cell < 9; cell++) if (!state.boards[board][cell]) out.push({ board, cell });
  }
  return out;
}

// The first arrow press selects the open square nearest the middle of where you can play. After
// that, each press moves to the nearest open square in that direction (skipping taken ones),
// preferring squares in the same row or column.
function moveSelection([dr, dc]) {
  const cells = legalCells();
  if (!cells.length) return;
  let best = null;
  let bestScore = Infinity;
  if (!pending) {
    const mid = cells.map(gridPos).reduce(([r, c], [y, x]) => [r + y / cells.length, c + x / cells.length], [0, 0]);
    for (const m of cells) {
      const [r, c] = gridPos(m);
      const score = (r - mid[0]) ** 2 + (c - mid[1]) ** 2;
      if (score < bestScore) { best = m; bestScore = score; }
    }
  } else {
    const [r0, c0] = gridPos(pending);
    for (const m of cells) {
      const [r, c] = gridPos(m);
      const along = (r - r0) * dr + (c - c0) * dc;
      if (along <= 0) continue;
      const across = Math.abs((r - r0) * dc + (c - c0) * dr);
      const score = along + across * 3;
      if (score < bestScore) { best = m; bestScore = score; }
    }
  }
  if (!best) return;
  pending = best;
  render();
}

document.addEventListener('keydown', (e) => {
  if ($('#screen-game').hidden || !session || session.watching || !state) return;
  if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
  const target = e.target instanceof Element ? e.target : null;
  // Typing in the chat, or a button other than a square has the focus: leave the keys alone.
  if (target?.closest('input, textarea, select, [contenteditable]')) return;
  if (KEY_DIRS[e.key]) {
    if (!isMyTurn() || busy) return;
    e.preventDefault(); // don't scroll the page
    moveSelection(KEY_DIRS[e.key]);
  } else if (e.key === 'Enter') {
    if (target?.closest('button, a, summary') && !target.closest('.cell')) return;
    if (!pending || !isMyTurn() || busy) return;
    e.preventDefault();
    submitMove();
  } else if (e.key === 'Escape' && pending && !busy) {
    pending = null;
    render();
  }
});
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

  // Random sides not picked yet: there's no X or O to show until the opponent joins.
  $('#player-X').parentElement.hidden = Boolean(state.sidePending);
  for (const role of ['X', 'O']) {
    const el = $(`#player-${role}`);
    el.querySelector('.pname').replaceChildren();
    if (state.players[role].account) el.querySelector('.pname').append(avatarEl({ username: state.players[role].name, avatar: state.players[role].avatar }, '22px'), ' ');
    el.querySelector('.pname').append(state.players[role].name || state.players[role].reservedFor || 'Open seat');
    if (state.players[role].rating != null) el.querySelector('.pname').append(' ', ratingPill(state.players[role].rating));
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
  renderRatingChange();
  renderStakes();
  renderDrawOffer();

  renderBoard(myTurn);

  $('#submit-move').disabled = !pending || busy || !myTurn;
  $('#submit-move').textContent = busy ? 'Submitting…' : 'Submit move';
  $('#clear-move').disabled = !pending || busy;
  document.querySelector('.actions').hidden = watching || state.status !== 'active';
  $('#leave').textContent = watching ? 'Back to lobby' : state.status === 'active' ? 'Leave game' : 'Back to home';
  // Offer a draw: both players in, no offer already open. Once per position.
  const bothIn = state.players.X.joined && state.players.O.joined;
  $('#offer-draw').hidden = watching || state.status !== 'active' || !bothIn || Boolean(state.drawOffer);
  const offeredHere = (state.drawOfferedAt || {})[me] === state.moves.length;
  $('#offer-draw').disabled = offeredHere || drawBusy;
  $('#offer-draw').title = offeredHere ? 'You can offer again after the next move' : '';
  // Over, and saved to your history: watch it again.
  $('#replay-this').hidden = watching || state.status !== 'finished' || !state.historyId || !social.signedIn();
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
    if (state.drawAgreed) return 'Draw agreed.';
    if (state.winner === 'draw') return "It's a draw. No moves left.";
    return state.winner === me ? 'You won! 🎉' : `${state.players[state.winner].name} won.`;
  }
  if (myTurn) {
    if (pending) return 'Press Submit (or Enter) to play your move.';
    return state.nextBoard === null ? 'Your turn. Play in any open board.' : 'Your turn. Play in the highlighted board.';
  }
  if (!state.players[them].joined) {
    const waiting = state.open ? 'Waiting for someone to join from the lobby…' : `Waiting for ${themName} to join…`;
    return state.sidePending ? `${waiting} X and O are picked at random when they do.` : waiting;
  }
  return `Waiting for ${themName} to move…`;
}

// What a spectator sees above the board.
function watchStatusText() {
  const name = (role) => state.players[role].name;
  if (state.status === 'gone') return 'This game has ended.';
  if (state.status === 'finished') {
    if (state.forfeitedBy) return `${name(state.forfeitedBy)} left the game, so ${name(state.winner)} won.`;
    if (state.drawAgreed) return 'Draw agreed.';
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

// After a rated game: how the ratings moved.
function renderRatingChange() {
  const el = $('#rating-change');
  const change = state.ratingChange;
  // Left or drawn by agreement too early to count (see the server's MIN_RATED_MOVES).
  if (!change && state.status === 'finished' && state.unratedReason === 'short') {
    el.hidden = false;
    el.textContent = `Not rated: the game ended before move ${state.minRatedMoves}, so ratings didn't change.`;
    return;
  }
  el.hidden = !change;
  if (!change) return;
  const line = ({ before, after }) => `${before} → ${after} (${after >= before ? '+' : '−'}${Math.abs(after - before)})`;
  el.textContent = session.watching
    ? `Ratings: ${state.players.X.name} ${line(change.X)} · ${state.players.O.name} ${line(change.O)}`
    : `Your rating: ${line(change[session.role])}`;
}

// +13, −19, ±0
const signed = (n) => (n > 0 ? `+${n}` : n < 0 ? `−${-n}` : '±0');

// A rated game in progress: what each result would do to your rating. The server worked these out
// when you both joined, and applies exactly these when the game ends.
let stakesKey = null;
function renderStakes() {
  const el = $('#stakes');
  const s = state.stakes;
  const active = !session.watching && state.status === 'active';
  // Two logged-in players who've used up today's rated games against each other.
  const capped = active && state.ratedCapped && state.players.X.joined && state.players.O.joined;
  const show = Boolean((s || capped) && active);
  el.hidden = !show;
  if (!show) return;
  if (capped && !s) {
    if (stakesKey === 'capped') return;
    stakesKey = 'capped';
    el.textContent = '';
    const note = document.createElement('span');
    note.className = 'stakes-label';
    note.textContent = "Unrated: you've played 5 rated games against each other today";
    el.append(note);
    el.removeAttribute('aria-label');
    return;
  }
  const mine = s[session.role];
  const early = state.moves.length < (state.minRatedMoves || 0);
  const key = JSON.stringify(mine) + early;
  if (key === stakesKey) return;
  stakesKey = key;
  el.textContent = '';
  const label = document.createElement('span');
  label.className = 'stakes-label';
  label.textContent = 'Rated';
  el.append(label);
  for (const [k, text] of [['win', 'Win'], ['draw', 'Draw'], ['loss', 'Loss']]) {
    const chip = document.createElement('span');
    chip.className = `stake stake-${k}`;
    const n = document.createElement('strong');
    n.textContent = signed(mine[k]);
    chip.append(`${text} `, n);
    el.append(chip);
  }
  if (early) {
    const note = document.createElement('span');
    note.className = 'stakes-note';
    note.textContent = `counts from move ${state.minRatedMoves}`;
    note.title = `Leaving, or agreeing a draw, before move ${state.minRatedMoves} doesn't change ratings.`;
    el.append(note);
  }
  const say = (n) => (n > 0 ? `goes up ${n}` : n < 0 ? `goes down ${-n}` : 'stays the same');
  el.setAttribute('aria-label', `Rated game. If you win, your rating ${say(mine.win)}. If it's a draw, it ${say(mine.draw)}. If you lose, it ${say(mine.loss)}.`);
}

// ---------- draw offers ----------

let drawBusy = false;
let drawKey = null;

function renderDrawOffer() {
  const el = $('#draw-offer');
  const offer = state.status === 'active' && !session.watching ? state.drawOffer : null;
  el.hidden = !offer;
  const key = offer ? `${session.code}:${offer}:${state.moves.length}:${drawBusy}` : null;
  if (!offer || key === drawKey) { drawKey = key; return; }
  drawKey = key;
  el.textContent = '';
  const text = document.createElement('span');
  text.className = 'draw-offer-text';
  const them = state.players[opponentRole()].name;
  if (offer === session.role) {
    text.textContent = `You offered a draw. Waiting for ${them} to answer.`;
    el.append(text);
    return;
  }
  text.textContent = `${them} offers a draw.`;
  const buttons = document.createElement('div');
  buttons.className = 'draw-offer-buttons';
  const decline = document.createElement('button');
  decline.type = 'button';
  decline.className = 'btn btn-small';
  decline.textContent = 'Decline';
  decline.disabled = drawBusy;
  decline.addEventListener('click', () => drawAction('decline'));
  const accept = document.createElement('button');
  accept.type = 'button';
  accept.className = 'btn btn-small btn-primary';
  accept.textContent = 'Accept draw';
  accept.disabled = drawBusy;
  accept.addEventListener('click', () => drawAction('accept'));
  buttons.append(decline, accept);
  el.append(text, buttons);
}

async function drawAction(action) {
  if (!live || drawBusy) return;
  drawBusy = true;
  render();
  try {
    const { state: s } = await live.send({ type: 'draw', action });
    $('#game-error').textContent = '';
    applyState(s);
  } catch (err) {
    // Accepting ends the game, which closes the connection before the reply arrives.
    if (state?.status === 'active') $('#game-error').textContent = err.message;
  } finally {
    drawBusy = false;
    render();
  }
}

$('#offer-draw').addEventListener('click', () => {
  if (!confirm(`Offer ${state.players[opponentRole()].name} a draw? If they accept, the game ends in a draw.`)) return;
  drawAction('offer');
});
$('#replay-this').addEventListener('click', () => {
  openReplay(state.historyId, 'game').catch((err) => { $('#game-error').textContent = err.message; });
});

function renderMeta() {
  if (!session) return;
  const parts = [session.watching ? `Watching game ${session.code}` : `Game ${session.code}`];
  // Rated or not, once the host is logged in (guests' games are never rated, so it's not said).
  if (state && state.players[state.host].account) parts.push(state.rated ? 'rated' : 'unrated');
  if (state && state.status === 'active') parts.push(connection === 'live' ? 'live' : 'reconnecting…');
  $('#meta').textContent = parts.join(' · ');
}

// ---------- marks (drawn as SVG, not letters) ----------

// Marks and wins animate in once, when they first appear. The board is rebuilt often (every
// update from the server, every click, every step of a replay), so each board remembers when
// each thing appeared and carries on its animation from there instead of restarting it.
const ANIM_MS = 1300;
const boardAnims = new WeakMap(); // board element -> { key, appearedAt: Map(thing -> time) }

function animate(el, key, ctx) {
  ctx.seen.add(key);
  if (!ctx.appearedAt.has(key)) ctx.appearedAt.set(key, ctx.still ? 0 : ctx.now);
  const elapsed = ctx.now - ctx.appearedAt.get(key);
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
  drawBoard($('#board'), state, {
    key: `${session.code}:${session.role || 'watch'}`,
    playable: myTurn && !busy ? playableBoards(state) : [],
    pending: myTurn ? pending : null,
    role: session.role,
    interactive: true,
  });
}

// Draws a game state into a .big-board element.
//   key          which game this is: when it changes, nothing already on the board animates
//   playable     boards to highlight as playable (yours, on your turn)
//   pending      { board, cell } you've selected but not submitted
//   role         your mark, for the selected square and the hover preview
//   interactive  squares are buttons (the live game) rather than plain boxes (a replay)
//   still        new marks appear without animating (a replay jumping several moves)
function drawBoard(boardEl, st, { key, playable = [], pending: selected = null, role = null, interactive = false, still = false }) {
  let anim = boardAnims.get(boardEl);
  const firstRender = !anim || anim.key !== key;
  if (firstRender) { anim = { key, appearedAt: new Map() }; boardAnims.set(boardEl, anim); }
  const ctx = { seen: new Set(), now: performance.now(), still: firstRender || still, appearedAt: anim.appearedAt };

  boardEl.replaceChildren();
  const last = st.moves[st.moves.length - 1];
  const bigLine = winningLine(st.boardWinners) || [];

  for (let b = 0; b < 9; b++) {
    const small = document.createElement('div');
    small.className = 'small-board';
    small.setAttribute('role', 'group');
    small.setAttribute('aria-label', `Board ${b + 1}`);
    if (playable.includes(b)) small.classList.add('playable');
    if (bigLine.includes(b)) small.classList.add('won-line');
    const owner = st.boardWinners[b];
    if (owner) small.classList.add('won', `won-${owner}`);

    for (let c = 0; c < 9; c++) {
      const cell = document.createElement(interactive ? 'button' : 'div');
      if (interactive) cell.type = 'button';
      cell.className = 'cell';
      cell.dataset.board = b;
      cell.dataset.cell = c;
      const value = st.boards[b][c];
      const legal = playable.includes(b) && !value;
      if (value) {
        const mark = markSvg(value, false);
        animate(mark, `m${b}.${c}${value}`, ctx);
        cell.append(mark);
        cell.classList.add(value, 'filled');
        if (last && last.board === b && last.cell === c) cell.classList.add('last');
      } else if (selected && selected.board === b && selected.cell === c) {
        const mark = markSvg(role, false);
        animate(mark, `m${b}.${c}${role}`, ctx);
        cell.append(mark, antsSvg());
        cell.classList.add(role, 'pending');
      } else if (legal) {
        // A faint preview of your mark, shown on hover.
        const ghost = markSvg(role, false);
        ghost.classList.add('ghost');
        cell.classList.add(role);
        cell.append(ghost);
      }
      if (interactive) {
        cell.tabIndex = legal ? 0 : -1;
        cell.setAttribute('aria-label', `Board ${b + 1}, square ${c + 1}: ${value || 'empty'}`);
      }
      small.append(cell);
    }

    if (owner) {
      const smallLine = owner === 'D' ? null : winningLine(st.boards[b]);
      if (smallLine) {
        const strike = strikeSvg(smallLine, owner, 'strike-small');
        animate(strike, `s${b}`, ctx);
        small.append(strike);
      }
      const overlay = document.createElement('div');
      overlay.className = `board-owner ${owner}`;
      if (owner === 'D') overlay.textContent = 'Draw';
      else overlay.append(markSvg(owner));
      animate(overlay, `w${b}`, ctx);
      small.append(overlay);
    }
    boardEl.append(small);
  }

  if (bigLine.length) {
    const strike = strikeSvg(bigLine, st.boardWinners[bigLine[0]], 'strike-big');
    animate(strike, 'big', ctx);
    boardEl.append(strike);
  }

  // Forget things that are no longer on the board (a selected square that was cleared, or a
  // replay stepping back), so they animate again if they come back.
  for (const k of anim.appearedAt.keys()) if (!ctx.seen.has(k)) anim.appearedAt.delete(k);
}

// ---------- replays (games from your history) ----------

let replay = null; // { game, states, index, from }

// Open a finished game: every position from the start, stepped through with ← and →.
async function openReplay(id, from = 'account') {
  const { game } = await api.getHistoryGame(id);
  const states = [newBoardState()];
  for (const m of game.moves) states.push(applyMove(states[states.length - 1], m.board, m.cell));
  replay = { game, states, index: 0, from };
  $('#replay-slider').max = states.length - 1;
  show('replay');
  renderReplay(true);
}

function stepReplay(to) {
  if (!replay) return;
  const index = Math.max(0, Math.min(replay.states.length - 1, to));
  if (index === replay.index) return;
  const still = index !== replay.index + 1; // only a single step forward animates
  replay.index = index;
  renderReplay(still);
}

function renderReplay(still = false) {
  const { game, states, index } = replay;
  const st = states[index];
  const last = states.length - 1;
  const atEnd = index === last;
  const me = game.you;
  const them = me === 'X' ? 'O' : 'X';

  for (const role of ['X', 'O']) {
    const el = $(`#replay-${role}`);
    const name = el.querySelector('.pname');
    name.textContent = game[role].name;
    if (game[role].rating != null) name.append(' ', ratingPill(game[role].rating));
    if (role === me) {
      const you = document.createElement('span');
      you.className = 'you';
      you.textContent = ' (you)';
      name.append(you);
    }
    el.classList.toggle('turn', !atEnd && st.status === 'active' && st.turn === role);
  }

  drawBoard($('#replay-board'), st, { key: `replay:${game.id}`, still });

  const status = $('#replay-status');
  status.className = 'status';
  if (atEnd) {
    const opp = game[them].name;
    if (game.reason === 'forfeit') status.textContent = game.winner === me ? `${opp} left the game, so you won.` : 'You left the game, so you lost.';
    else if (game.reason === 'agreed') status.textContent = `Draw agreed after ${last} move${last === 1 ? '' : 's'}.`;
    else if (game.winner === 'draw') status.textContent = "It's a draw. No moves left.";
    else status.textContent = game.winner === me ? 'You won! 🎉' : `${opp} won.`;
    const result = game.winner === 'draw' ? 'draw' : game.winner === me ? `win-${me}` : `lose-${game.winner}`;
    status.classList.add('result', `result-${result}`);
  } else if (index === 0) {
    status.textContent = last ? `Start of the game. ${game.X.name} plays X and goes first.` : 'No moves were played.';
  } else {
    const player = st.moves[index - 1].player;
    status.textContent = `Move ${index} of ${last}: ${game[player].name} (${player})`;
  }

  const rating = $('#replay-rating');
  const mine = game[me];
  rating.hidden = !(atEnd && game.rated && mine.ratingAfter != null);
  if (!rating.hidden) {
    rating.textContent = `Your rating: ${mine.rating} → ${mine.ratingAfter} (${signed(mine.ratingAfter - mine.rating)})`;
  }

  $('#replay-slider').value = index;
  $('#replay-first').disabled = $('#replay-prev').disabled = index === 0;
  $('#replay-last').disabled = $('#replay-next').disabled = atEnd;
  const when = new Date(game.endedAt).toLocaleString(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' });
  $('#replay-meta').textContent = `${when} · ${game.rated ? 'rated' : 'unrated'}`;
}

$('#replay-first').addEventListener('click', () => stepReplay(0));
$('#replay-prev').addEventListener('click', () => stepReplay(replay.index - 1));
$('#replay-next').addEventListener('click', () => stepReplay(replay.index + 1));
$('#replay-last').addEventListener('click', () => stepReplay(Infinity));
$('#replay-slider').addEventListener('input', (e) => stepReplay(Number(e.target.value)));
$('#replay-back').addEventListener('click', () => {
  const from = replay?.from || 'account';
  replay = null;
  show(from === 'game' && session ? 'game' : from === 'game' ? 'home' : from);
});

// ← and → step through a replay; Home and End jump to the start and the end.
document.addEventListener('keydown', (e) => {
  if ($('#screen-replay').hidden || !replay) return;
  if (e.altKey || e.ctrlKey || e.metaKey) return;
  const target = e.target instanceof Element ? e.target : null;
  if (target?.closest('input:not([type=range]), textarea, select, [contenteditable]')) return;
  if (target?.matches('input[type=range]')) return; // the slider moves itself
  const to = { ArrowLeft: replay.index - 1, ArrowRight: replay.index + 1, Home: 0, End: Infinity }[e.key];
  if (to === undefined) return;
  e.preventDefault();
  stepReplay(to);
});

// ---------- chat ----------

// Unread game chat, plus new messages and friend requests.
function updateTitle() {
  const n = unread + social.unreadTotal();
  document.title = n ? `(${n}) ${BASE_TITLE}` : BASE_TITLE;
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

  log.replaceChildren();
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
  if (!text || !session || state?.status !== 'active' || !live) return;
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
    const { chat: list } = await live.send({ type: 'chat', text });
    outbox = outbox.filter((m) => m !== local);
    mergeChat(list);
  } catch (err) {
    outbox = outbox.filter((m) => m !== local);
    input.value = text;
    $('#chat-error').textContent = err.message;
    renderChat();
  }
});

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
  const reserved = s.players[guestRole].reservedFor;
  const me = social.user();
  if (s.status !== 'active') $('#join-error').textContent = 'This game is already over.';
  else if (s.players[guestRole].joined) $('#join-error').textContent = 'Someone already joined this game.';
  else if (reserved && (!social.signedIn() || me.username.toLowerCase() !== reserved.toLowerCase())) {
    $('#join-error').textContent = `This game is for ${reserved}. Log in as ${reserved} to join.`;
  } else if (s.open && !social.signedIn()) {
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
  // role null: random sides, not picked until you join.
  const side = (role, name) => {
    const el = document.createElement('div');
    el.className = `jd-side side-${role || 'random'}`;
    const mark = document.createElement('span');
    if (role) {
      mark.className = `jd-mark mark mark-${role}`;
      mark.append(markSvg(role));
    } else {
      mark.className = 'jd-mark jd-random';
      mark.textContent = '?';
    }
    const who = document.createElement('span');
    who.className = 'jd-name';
    who.textContent = name;
    const rating = name === 'You' ? (social.signedIn() ? social.user().rating : null) : s.players[hostRole].rating;
    if (rating != null) who.append(' ', ratingPill(rating));
    const note = document.createElement('span');
    note.className = 'jd-note';
    const verb = name === 'You' ? 'go' : 'goes';
    note.textContent = role ? `${verb} ${role === 'X' ? 'first' : 'second'}` : 'X or O';
    el.append(mark, who, note);
    return el;
  };

  const host = s.players[hostRole].name;
  if (s.open) line('jd-who', bold(host), ' is looking for an opponent');
  else line('jd-who', bold(host), ' invited you to play');

  const sides = s.sidePending ? [side(null, host), side(null, 'You')] : [side(hostRole, host), side(guestRole, 'You')];
  if (!s.sidePending && hostRole === 'O') sides.reverse(); // X on the left
  const vs = document.createElement('span');
  vs.className = 'vs';
  vs.textContent = 'vs';
  line('jd-sides', sides[0], vs, sides[1]);

  // The game's settings: who can watch, and whether it's rated.
  const settings = line('jd-settings');
  const setting = (label, text) => {
    const row = document.createElement('div');
    row.className = 'jd-setting';
    const l = document.createElement('span');
    l.className = 'jd-setting-label';
    l.textContent = label;
    const t = document.createElement('span');
    t.textContent = text;
    row.append(l, t);
    settings.append(row);
  };
  if (s.sidePending) setting('Random sides', 'X or O is picked for each of you when you join. X goes first');
  setting(s.watchable ? 'Public' : 'Private', s.watchable
    ? 'Anyone can watch from the lobby (not the chat)'
    : 'Nobody else can watch');
  const ratedChoice = s.ratedChoice !== false;
  if (!s.players[hostRole].account) setting('Unrated', `${host} isn't logged in, so ratings don't change`);
  else if (!ratedChoice) setting('Unrated', `${host} made this a friendly game: ratings don't change`);
  else if (social.signedIn()) setting('Rated', 'Both your ratings change when it ends');
  else setting('Rated', "You're not logged in, so it won't count. Log in to play it rated");
  box.hidden = false;
}

// ---------- lobby ----------

let lobbyLive = null; // the lobby's live connection, while it's on screen
let cameFrom = null;  // 'lobby' | 'friends': where Back on the start and join screens goes

// The lobby is pushed by the server whenever a game is listed, starts, moves or ends.
function startLobby() {
  if (lobbyLive) return;
  $('#lobby-meta').textContent = 'Connecting…';
  loadLeaderboard();
  lobbyLive = api.connect(api.LOBBY_PATH, {
    message(msg) {
      if (msg.type !== 'lobby') return;
      $('#lobby-error').textContent = '';
      renderLobby(msg);
    },
    status(s) {
      $('#lobby-meta').textContent = s === 'live' ? 'Live' : 'Reconnecting…';
    },
  });
}

function stopLobby() {
  if (lobbyLive) lobbyLive.close();
  lobbyLive = null;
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

function nameWithMark(name, role, rating = null) {
  const span = document.createElement('span');
  span.append(name, ' ');
  if (rating != null) span.append(ratingPill(rating), ' ');
  if (role) { // no mark yet with random sides
    const mark = document.createElement('span');
    mark.className = `mark mark-${role}`;
    mark.append(markSvg(role));
    span.append(mark);
  }
  return span;
}

// The highest-rated players, under the lobby's games.
async function loadLeaderboard() {
  const list = $('#leaderboard');
  try {
    const { users } = await api.leaderboard();
    list.textContent = '';
    const me = social.user();
    users.forEach((u, i) => {
      const li = document.createElement('li');
      li.className = 'lobby-item leader';
      if (me && me.username === u.username) li.classList.add('is-me');
      const rank = document.createElement('span');
      rank.className = 'leader-rank';
      rank.textContent = i + 1;
      const info = document.createElement('div');
      const name = document.createElement('div');
      name.className = 'lobby-names';
      name.textContent = u.username;
      const meta = document.createElement('div');
      meta.className = 'meta';
      meta.textContent = `${u.wins} W · ${u.losses} L · ${u.draws} D`;
      info.append(name, meta);
      const rating = document.createElement('span');
      rating.className = 'leader-rating';
      rating.textContent = u.rating;
      li.append(rank, avatarEl(u, '34px'), info, rating);
      list.append(li);
    });
    if (!users.length) list.append(emptyItem('Nobody has played a rated game yet. Log in and play someone who is logged in too.'));
  } catch {
    list.textContent = '';
    list.append(emptyItem("Couldn't load the ratings."));
  }
}

function minutesAgo(iso) {
  const min = Math.floor((Date.now() - Date.parse(iso)) / 60000);
  return min < 1 ? 'just now' : `${min} min`;
}

function renderLobby({ open, live }) {
  const openList = $('#lobby-open');
  openList.replaceChildren();
  for (const g of open) {
    const names = document.createElement('div');
    names.className = 'lobby-names';
    names.append(nameWithMark(g.hostName, g.hostRole, g.hostRating));
    const you = g.hostRole === 'X' ? 'O' : 'X';
    const sides = g.sidePending || !g.hostRole ? 'Random sides' : `You'd play ${you}${you === 'X' ? ' and go first' : ''}`;
    const meta = `${sides} · ${g.rated ? 'rated' : 'unrated'} · waiting ${minutesAgo(g.createdAt)}`;
    openList.append(lobbyItem(names, meta, 'Play', true, () => {
      cameFrom = 'lobby';
      resetJoinInvite();
      $('#join-form').reset();
      show('join');
      $('#join-form').code.value = g.code;
      showJoinInvite(g.code);
    }));
  }
  if (!open.length) openList.append(emptyItem('Nobody is waiting right now. Start a game and pick “Anyone” to be listed here.'));

  const liveList = $('#lobby-live');
  liveList.replaceChildren();
  for (const g of live) {
    const names = document.createElement('div');
    names.className = 'lobby-names';
    const vs = document.createElement('span');
    vs.className = 'vs';
    vs.textContent = 'vs';
    names.append(nameWithMark(g.X, 'X', g.ratings?.X), ' ', vs, ' ', nameWithMark(g.O, 'O', g.ratings?.O));
    const meta = `${g.moves} move${g.moves === 1 ? '' : 's'} · ${g[g.turn]}'s turn${g.rated ? ' · rated' : ''}`;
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

social.init({
  show,
  back() { show(session ? 'game' : 'home'); },
  playFriend,
  joinInvite,
  currentGameCode: () => (session && !session.watching ? session.code : null),
  openReplay,
  openGame: (code) => openGameFromFriend(code),
  changed() {
    updateTitle();
    updateStartForm();
    if (session && state) render();
  },
});
updateStartForm();

// A link like ?join=123456 opens straight to the join form.
let resumed = Promise.resolve();
const joinParam = new URLSearchParams(location.search).get('join');
if (joinParam && /^\d{6}$/.test(joinParam)) {
  clearSession();
  show('join');
  $('#join-form').code.value = joinParam;
  showJoinInvite(joinParam);
} else {
  resumed = resume();
}

// A friend's game waiting in the lobby (from a notification or a pop-up): its join screen. A game
// you're in the middle of comes first: you stay in it.
function openGameFromFriend(code) {
  resumed.then(() => {
    if (inGame()) { show('game'); return; }
    cameFrom = null;
    resetJoinInvite();
    $('#join-form').reset();
    show('join');
    $('#join-form').code.value = code;
    showJoinInvite(code);
  });
}

// The installed app: service worker (fast start, offline screen, notifications), and opening a
// friend's conversation or game from a notification.
// (After any saved game has been resumed, so that doesn't then replace the screen opened here.)
initPwa({
  openDm: (name) => resumed.then(() => social.openDmSoon(name)),
  openGame: openGameFromFriend,
  openFriends: () => resumed.then(() => social.openFriendsSoon()),
});
initInstall();
