import { playableBoards, isLegalMove, winningLine, newBoardState, applyMove } from './game.js';
import * as api from './api.js?v=32'; // same URL as in social.js, so both share one sign-in
import * as social from './social.js?v=52';
import { initPwa } from './pwa.js?v=5';
import { initInstall } from './install.js?v=2';
import { initUpdateCheck } from './update-check.js?v=1';
import * as banner from './banner.js?v=15';
import { avatarEl } from './avatars.js?v=3';
import { isCreator } from './rules.js?v=9';
import { markSvg, strikeSvg } from './marks.js?v=2';
import * as hero from './hero.js?v=9';
import { initSegmented } from './segmented.js?v=3';
import { botMove } from './coach.js?v=2';
import { reviewPanel } from './review.js?v=2';
import { messageTools, setServerTime } from './message-edit.js?v=3';
import { reactable, reactionsPill, openPicker } from './reactions.js?v=4';
import { receiptLabels, receiptLine } from './receipts.js?v=4';
import { needsStamp, stampLine, timeText, slideForTimes } from './timestamps.js?v=2';
import { someoneHere, lastSeen, onLook } from './attention.js?v=1';
import { replyTools } from './replies.js?v=1';
import { sizeEmoji, sizeTyped } from './big-emoji.js?v=3';

const GAMES_KEY = 'utt-games';     // every game you're playing on this device: [{ code, token, role }]
const FOCUS_KEY = 'utt-focus';     // the one that was on screen, reopened when the app comes back
const OLD_SESSION_KEY = 'utt-session'; // before several games at once: just the one game
const BOT_GAMES_KEY = 'utt-bot-games'; // games against the computer on this device: [{ code, role, level, side, names, moves }]
// The computer's three levels (js/engine.js): what each is called, and what the start form says.
const BOT_LEVELS = {
  novice: { name: 'Novice', about: 'Knows the rules and grabs an easy win, but often misses what you’re planning. Good for learning.' },
  intermediate: { name: 'Intermediate', about: 'Thinks a few moves ahead, takes the boards you leave open and blocks your obvious threats.' },
  expert: { name: 'Expert', about: 'Looks deep into the game before every move. Very hard to beat.' },
};
const BASE_TITLE = document.title;
const WIDE_LAYOUT = '(min-width: 1000px)'; // keep in sync with css/style.css
const RULES_SCREENS = ['home', 'game']; // where "How to play" is shown
const TYPING_SHOW_MS = 6000;  // "typing…" disappears this long after the last sign of typing
const TYPING_SEND_MS = 3000;  // while you type, "I'm typing" is sent again this often

// You can play several games at once. Each one keeps its own live connection while the app is
// open, so moves in a game you're not looking at still arrive (and pop up at the top of the
// screen). Each game is a record:
//   session      { code, token, role }, or { code, watching: true } for a spectator, or
//                { code, role, bot: level, side } for a game against the computer (played on
//                this device only: no server, no chat, never rated)
//   state        public game state from the server (null until the first update arrives)
//   live         its live connection (api.connect)
//   connection   'live' | 'connecting'
//   spectators   how many people are watching, once the server has said
//   presence     { X, O }: 'online' (looking at the game), 'away' (open but hidden) or 'offline'
//                (not open), once the server has said; null until then
//   chat, outbox messages from the server, and mine it hasn't confirmed yet
//   unseen       opponent messages that arrived while you were looking at something else
//   pending      { board, cell } selected but not yet submitted
//   busy         a move is being submitted
//   drawBusy     a draw offer or answer is being sent
//   view         looking back through the moves: the move number shown, or null for now
//   receipts     how far each player has read in the chat, from the server: { X?, O? }, each
//                { read, readAt }; seenSent: the last message (id) I told it I've read
//   theyType     the opponent is typing in the chat (a timer that clears it), or null
//   typingSentAt when I last told the opponent I'm typing (0: I'm not)
//   thinking     (against the computer) it's working out its move
const games = new Map(); // code -> record, for the games you're playing (not watching)
let cur = null;          // the game on screen, if any (one of `games`, or one you're watching)

let unread = 0;          // opponent messages that arrived while the tab was hidden
let localId = 0;

const $ = (sel) => document.querySelector(sel);

function gameRecord(session, state = null) {
  const g = {
    session, state, live: null, connection: 'connecting', spectators: null, presence: null,
    chat: [], outbox: [], unseen: 0, pending: null, busy: false, drawBusy: false, view: null, positions: null,
    theyType: null, typingSentAt: 0, receipts: {}, seenSent: 0,
  };
  // Resolves once the server has said what the game looks like (or that it's gone).
  g.ready = new Promise((resolve) => { g.markReady = resolve; });
  if (state) g.markReady();
  return g;
}

// ---------- screens ----------

// Google Analytics (js/analytics.js): each screen counts as a page; the first one is the page itself.
let screensShown = 0;
const logEvent = (name, params) => window.uttAnalytics?.event(name, params);

function show(name) {
  if (screensShown++ && $(`#screen-${name}`)?.hidden) window.uttAnalytics?.screen(name);
  // Home and the lobby are away from any game: stop watching, and the game you were playing
  // carries on in the background (it's in the list on the home screen).
  if ((name === 'home' || name === 'lobby') && cur) {
    if (cur.session.watching) stopWatching();
    cur = null;
    saveFocus();
  }
  // A different screen starts at its top, not wherever the last one was scrolled to.
  if ($(`#screen-${name}`)?.hidden) window.scrollTo(0, 0);
  for (const el of document.querySelectorAll('.screen')) {
    el.hidden = el.id !== `screen-${name}`;
  }
  if (name === 'game' && cur) { cur.unseen = 0; renderMyGames(); }
  document.querySelector('.app').classList.toggle('in-game', name === 'game');
  // The replay screen gets wider on a wide screen, with the review beside the board (css/style.css).
  document.querySelector('.app').classList.toggle('in-replay', name === 'replay');
  if (name !== 'game') document.querySelector('.app').classList.remove('has-review');
  document.querySelector('.app').classList.toggle('watching', name === 'game' && Boolean(cur?.session.watching));
  // Against the computer there's no chat either: the board gets the same layout as watching.
  document.querySelector('.app').classList.toggle('vs-computer', name === 'game' && Boolean(cur?.session.bot));
  if (name === 'lobby') startLobby(); else stopLobby();
  if (name === 'home') { renderMyGames(); hero.start(); } else hero.stop();
  social.onShow(name);
  // How to play: on the home screen (where new players start) and beside the game. Elsewhere
  // (start, join, lobby, friends, account...) it's only clutter.
  document.querySelector('.rules').hidden = !RULES_SCREENS.includes(name);
  // On wide screens the how-to sits open beside the board during a game.
  if (name === 'game' && matchMedia(WIDE_LAYOUT).matches) document.querySelector('.rules').open = true;
}

const onGameScreen = (g) => g === cur && !$('#screen-game').hidden;

// ---------- the games you're playing (survive a page refresh) ----------

function saveGames() {
  const list = [...games.values()]
    .filter((g) => !g.session.watching && !g.session.bot && (!g.state || g.state.status === 'active'))
    .map(({ session: { code, token, role } }) => ({ code, token, role }));
  try { localStorage.setItem(GAMES_KEY, JSON.stringify(list)); } catch {}
  saveBotGames();
}

function loadGames() {
  let list = null;
  try { list = JSON.parse(localStorage.getItem(GAMES_KEY)); } catch {}
  if (!Array.isArray(list)) {
    // The single game saved by the version before several games at once.
    let old = null;
    try { old = JSON.parse(localStorage.getItem(OLD_SESSION_KEY)); } catch {}
    list = old?.code && old?.token ? [old] : [];
    if (list.length) try { localStorage.setItem(FOCUS_KEY, list[0].code); } catch {}
  }
  try { localStorage.removeItem(OLD_SESSION_KEY); } catch {}
  return list.filter((s) => s && /^\d{6}$/.test(s.code) && typeof s.token === 'string');
}

function saveFocus() {
  try {
    if (cur && !cur.session.watching) localStorage.setItem(FOCUS_KEY, cur.session.code);
    else localStorage.removeItem(FOCUS_KEY);
  } catch {}
}

function loadFocus() {
  try { return localStorage.getItem(FOCUS_KEY); } catch { return null; }
}

// Start keeping up with a game you're playing.
function track(g) {
  games.set(g.session.code, g);
  saveGames();
  connectGame(g);
  renderMyGames();
}

// ---------- games against the computer ----------

// They're played on this device: the page keeps the board, and the computer's moves come from
// js/engine.js (through js/coach.js). Nothing goes to the server, they're never rated, and they
// work with no connection. Unfinished ones are kept on the device, so they come back after a
// reload.

const botName = (level) => BOT_LEVELS[level]?.name || 'Computer';

function saveBotGames() {
  const list = [...games.values()]
    .filter((g) => g.session.bot && g.state?.status === 'active')
    .map(({ session: { code, role, bot, side }, state }) => ({
      code, role, level: bot, side, names: { X: state.players.X.name, O: state.players.O.name },
      moves: state.moves.map(({ board, cell }) => ({ board, cell })),
    }));
  try { localStorage.setItem(BOT_GAMES_KEY, JSON.stringify(list)); } catch {}
}

// The game's state, laid out like the server's (players, host...) so the game screen shows it
// like any other game.
function botGameState(role, level, names = null) {
  const them = role === 'X' ? 'O' : 'X';
  const me = social.user();
  const human = me && (!names || names[role] === me.username)
    ? { name: me.username, joined: true, account: true, avatar: me.avatar }
    : { name: names?.[role] || 'Guest', joined: true };
  return {
    ...newBoardState(),
    players: { [role]: human, [them]: { name: botName(level), joined: true, bot: level } },
    host: role,
    open: false,
    watchable: false,
    bot: level,
  };
}

function botRecord(session, state) {
  const g = gameRecord(session, state);
  g.connection = 'live'; // nothing to connect to: it's all on this device
  g.thinking = false;
  return g;
}

function loadBotGames() {
  let list = [];
  try { list = JSON.parse(localStorage.getItem(BOT_GAMES_KEY)) || []; } catch {}
  if (!Array.isArray(list)) return;
  for (const saved of list) {
    if (!saved || typeof saved.code !== 'string' || !BOT_LEVELS[saved.level] || games.has(saved.code)) continue;
    const role = saved.role === 'O' ? 'O' : 'X';
    let state = botGameState(role, saved.level, saved.names);
    try {
      for (const m of saved.moves || []) state = applyMove(state, m.board, m.cell);
    } catch { continue; } // damaged: leave it out
    if (state.status !== 'active') continue;
    const g = botRecord({ code: saved.code, role, bot: saved.level, side: saved.side }, state);
    games.set(g.session.code, g);
    botTurn(g);
  }
}

// Start a game against the computer. side: 'X', 'O' or 'random'.
function startBotGame(level, side) {
  const role = side === 'random' ? (Math.random() < 0.5 ? 'X' : 'O') : side === 'O' ? 'O' : 'X';
  const code = `bot-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const g = botRecord({ code, role, bot: level, side }, botGameState(role, level));
  games.set(code, g);
  saveGames();
  logEvent('start_game', { opponent: 'computer', level });
  openGame(g);
  botTurn(g);
}

// The computer's turn: it works out its move in the background, and takes at least a moment so
// its reply doesn't appear before yours has landed.
function botTurn(g) {
  const s = g.state;
  if (!s || s.status !== 'active' || s.turn === g.session.role || g.thinking) return;
  g.thinking = true;
  const started = performance.now();
  const at = s.moves.length;
  const minMs = g.session.bot === 'expert' ? 400 : 650 + Math.random() * 450;
  if (g === cur) render();
  const playIt = (mv) => {
    g.thinking = false;
    if (games.get(g.session.code) !== g || g.state.status !== 'active' || g.state.moves.length !== at) return;
    if (!mv || !isLegalMove(g.state, mv.board, mv.cell)) mv = anyLegalMove(g.state);
    applyState(g, applyMove(g.state, mv.board, mv.cell));
    saveGames();
  };
  botMove(s.moves, g.session.bot)
    .catch(() => null)
    .then((mv) => setTimeout(() => playIt(mv), Math.max(0, minMs - (performance.now() - started))));
}

function anyLegalMove(state) {
  for (const board of playableBoards(state)) {
    for (let cell = 0; cell < 9; cell++) if (!state.boards[board][cell]) return { board, cell };
  }
  return null;
}

// Your move against the computer: straight onto the board, then it's the computer's turn.
function playBotMove(g) {
  const { board, cell } = g.pending;
  g.pending = null;
  if (g === cur) $('#game-error').textContent = '';
  applyState(g, applyMove(g.state, board, cell));
  saveGames();
  botTurn(g);
}

// Play the same level again, on the same side (or a new random one).
$('#bot-again').addEventListener('click', () => {
  const g = cur;
  if (!g?.session.bot) return;
  forget(g);
  startBotGame(g.session.bot, g.session.side || g.session.role);
});

// Stop keeping up with it (you left, or you closed a game that's over).
function forget(g) {
  if (g.live) g.live.close();
  g.live = null;
  games.delete(g.session.code);
  saveGames();
  renderMyGames();
}

// ---------- start / join ----------

$('#start-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.currentTarget;
  const button = form.querySelector('[type=submit]');
  $('#start-error').textContent = '';
  // Against the computer: it starts straight away, on this device.
  if (form.opponent.value === 'computer') {
    startBotGame(form.level.value, form.side.value);
    form.reset();
    updateStartForm();
    return;
  }
  button.disabled = true;
  try {
    const open = form.opponent.value === 'anyone';
    // Signed in and inviting a friend: they get an invitation, and only they can join.
    const friend = !open && social.signedIn() && social.invitePick() ? social.friendNamed(social.invitePick()) : null;
    const { code, token, role, state: s } = await api.createGame(form.hostName.value, {
      open,
      side: form.side.value,
      watchable: form.watchable.checked,
      rated: social.signedIn() ? form.rated.checked : undefined,
      friend: friend ? friend.username : undefined,
    });
    logEvent('start_game', { opponent: friend ? 'friend_invited' : open ? 'anyone' : 'friend', rated: social.signedIn() && form.rated.checked });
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
  // Already playing it (on this device): just go there.
  if (games.has(code)) {
    form.reset();
    resetJoinInvite();
    openGame(games.get(code));
    return;
  }
  button.disabled = true;
  try {
    // An open game needs the joiner's name: look the game up first if that hasn't happened yet.
    if (inviteCode !== code) await showJoinInvite(code);
    const nameField = $('#join-name-field');
    if (social.signedIn()) nameField.hidden = true; // logged in: you play under your username
    if (!nameField.hidden && !form.name.value.trim()) {
      $('#join-error').textContent = 'Enter your name to join.';
      form.name.focus();
      return;
    }
    const { token, role, state: s } = await api.joinGame(code, nameField.hidden ? undefined : form.name.value);
    logEvent('join_game', { via: 'code' });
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

// ---------- names of players who aren't logged in ----------

// A name typed by someone who isn't logged in can't be a player's username (in any capitals):
// say so as they type, before they press the button. The server checks again either way.
const NAME_CHECK_MS = 400;
function watchGuestName(input, errorEl) {
  let timer = null;
  let seq = 0;
  input.addEventListener('input', () => {
    clearTimeout(timer);
    const mine = ++seq;
    if (errorEl.dataset.nameTaken) { errorEl.textContent = ''; delete errorEl.dataset.nameTaken; }
    const name = input.value.trim();
    if (social.signedIn() || !/^[A-Za-z0-9_]{3,20}$/.test(name)) return; // can't be a username
    timer = setTimeout(async () => {
      try {
        const { user } = await api.getProfile(name);
        if (mine !== seq || input.value.trim() !== name || !user) return;
        errorEl.textContent = `${user.username} is the username of a player with an account. Log in, or pick another name.`;
        errorEl.dataset.nameTaken = '1';
      } catch {} // 404: nobody has that username, so it's fine
    }, NAME_CHECK_MS);
  });
}
watchGuestName($('#start-form').hostName, $('#start-error'));
watchGuestName($('#join-form').name, $('#join-error'));

// ---------- start options ----------

function updateStartForm() {
  const form = $('#start-form');
  const anyone = form.opponent.value === 'anyone';
  const computer = form.opponent.value === 'computer';
  // Signed in: you play under your username.
  const me = social.user();
  const signedIn = social.signedIn();
  // Against the computer there's nobody to invite, nothing to share or watch, and no rating.
  $('#bot-level-field').hidden = !computer;
  $('#watchable-field').hidden = computer;
  $('#start-submit').textContent = computer ? 'Start game' : 'Create game';
  $('#invite-field').hidden = computer || anyone || !signedIn || !social.friends().length;
  $('#host-name-field').hidden = signedIn || computer;
  $('#rated-field').hidden = !signedIn || computer;
  form.hostName.required = !signedIn && !computer;
  $('#playing-as').hidden = !signedIn;
  if (computer) {
    const level = BOT_LEVELS[form.level.value] || BOT_LEVELS.novice;
    $('#bot-level-hint').textContent = level.about;
    if (signedIn) {
      $('#playing-as').textContent = '';
      const b = document.createElement('strong');
      b.textContent = me.username;
      $('#playing-as').append('Playing as ', b);
    }
    const side = form.side.value;
    const sideText = side === 'X' ? 'You play X and go first.'
      : side === 'O' ? `You play O, and the ${level.name} computer plays X and goes first.`
      : 'X or O is picked at random. X goes first.';
    $('#start-hint').textContent = `${sideText} Games against the computer are played on this device, are never rated, and work without a connection.`;
    return;
  }
  const rated = signedIn && form.rated.checked;
  $('#playing-as').hidden = !signedIn;
  if (signedIn) {
    $('#playing-as').textContent = '';
    const b = document.createElement('strong');
    b.textContent = me.username;
    $('#playing-as').append('Playing as ', b, ' ', ratingPill(me.rating));
  }
  const friend = !anyone && signedIn && social.invitePick() ? social.friendNamed(social.invitePick()) : null;
  const side = form.side.value;
  const who = anyone ? 'your opponent' : (friend?.username || 'your friend');
  const sideText = side === 'X' ? 'You play X and go first.'
    : side === 'O' ? `You play O, and ${who} plays X and goes first.`
    : 'X or O is picked at random when your opponent joins. X goes first.';
  const ratedText = rated ? ' It\'s rated, so only a player who is logged in can join.' : '';
  const shareText = anyone
    ? `Your game is listed in the lobby until someone joins. You also get a code you can send.${ratedText}`
    : friend
      ? `${friend.username} gets an invitation in their messages. Only they can join${rated ? ', and the game is rated' : ''}.`
      : `You'll get a 6-digit code to send to your friend. They put their name in when they join.${ratedText}`;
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

// Open the start form to play a friend (from the friends list or a conversation). Any games
// you're already playing carry on.
function playFriend(username) {
  const form = $('#start-form');
  form.reset();
  form.opponent.value = 'friend';
  const friend = social.friendNamed(username);
  if (friend) social.setInvite(friend.username);
  cameFrom = 'friends';
  updateStartForm();
  show('start');
}

// Join the game a friend invited you to (from a message or a notification).
async function joinInvite(code) {
  if (games.has(code)) { openGame(games.get(code)); return; }
  const { token, role, state: s } = await api.joinGame(code);
  logEvent('join_game', { via: 'invitation' });
  enterGame({ code, token, role }, s);
}
$('#start-form').addEventListener('input', updateStartForm);
$('#start-form').addEventListener('change', updateStartForm);

function openStart() {
  show('start');
  updateStartForm();
  const form = $('#start-form');
  if (!social.signedIn()) form.hostName.focus();
}

$('#go-start').addEventListener('click', () => { cameFrom = null; openStart(); });
$('#go-join').addEventListener('click', () => { cameFrom = null; resetJoinInvite(); $('#join-form').reset(); show('join'); $('#join-form').code.focus(); });
$('#go-lobby').addEventListener('click', () => show('lobby'));
$('#lobby-start').addEventListener('click', () => { cameFrom = 'lobby'; openStart(); });
// The title goes home, where the games you're playing are listed.
$('#home-link').addEventListener('click', () => show('home'));
for (const b of document.querySelectorAll('[data-back]')) {
  b.addEventListener('click', () => {
    // Back from a join or start opened from the lobby (or friends) goes back there.
    if (cameFrom && b.closest('#screen-join, #screen-start')) show(cameFrom);
    else show('home');
    cameFrom = null;
  });
}

// × on the game: back to the home screen. The game carries on, and its moves still arrive.
// A game that's over is closed for good.
function closeGame() {
  const g = cur;
  if (!g) { show('home'); return; }
  if (g.session.watching) { show('lobby'); return; }
  if (g.state && g.state.status !== 'active') forget(g);
  show('home');
}
$('#close-game').addEventListener('click', closeGame);

$('#leave').addEventListener('click', () => {
  const g = cur;
  if (!g) return;
  if (g.session.watching) { show('lobby'); return; }
  if (g.session.bot) {
    if (g.state.status === 'active' && !confirm("Leave this game against the computer? It isn't rated, so nothing changes.")) return;
    forget(g);
    show('home');
    return;
  }
  if (g.state?.status === 'active') {
    const forfeit = g.state.players[opponentRole(g)].joined ? ' You will forfeit and your opponent wins.' : '';
    if (!confirm(`Leave this game?${forfeit} The game and chat are deleted.`)) return;
    api.deleteGame(g.session.code, g.session.token).catch(() => {});
  }
  forget(g);
  show('home');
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
  return new URL(`join.html?code=${cur.session.code}`, location.href).href;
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

// A game you just started or joined (or are starting to watch): keep up with it, and show it.
function enterGame(session, state) {
  cameFrom = null;
  if (session.watching) {
    if (cur?.session.watching) stopWatching();
    const g = gameRecord(session, state);
    if (state.status === 'active') connectGame(g);
    openGame(g);
    return;
  }
  let g = games.get(session.code);
  if (!g) {
    g = gameRecord(session, state);
    if (state.status === 'active') track(g);
    else games.set(session.code, g);
  }
  openGame(g);
}

// Put a game on screen.
function openGame(g) {
  if (cur && cur !== g && cur.session.watching) stopWatching();
  if (cur !== g) { chatTools.reset(); chatReplies.reset(); lastStatus = null; stakesKey = null; drawKey = null; }
  cur = g;
  g.unseen = 0;
  g.view = null;
  banner.hide(`game-${g.session.code}`);
  saveFocus();
  show('game');
  render(true);
  if (!g.session.watching) { renderChat(true); sendSeen(g); }
  renderMyGames();
}

function stopWatching() {
  if (cur?.live) cur.live.close();
  if (cur) cur.live = null;
}

// Spectate a game from the lobby: the board only, no chat, no moves.
async function watchGame(code) {
  $('#lobby-error').textContent = '';
  if (games.has(code)) { openGame(games.get(code)); return; } // one of yours
  try {
    const { state: s } = await api.getGame(code);
    if (!s.watchable) throw new api.ApiError(403, 'This game is private.');
    enterGame({ code, watching: true }, s);
  } catch (err) {
    $('#lobby-error').textContent = err.status === 404 ? 'That game just ended.' : err.message;
  }
}

function isMyTurn(g = cur) {
  // Nobody can play until both players have joined.
  return Boolean(g && g.state) && !g.session.watching && g.state.status === 'active' && bothJoined(g.state) && g.state.turn === g.session.role;
}

const bothJoined = (s) => Boolean(s.players.X.joined && s.players.O.joined && !s.sidePending);

function opponentRole(g = cur) {
  return g.session.role === 'X' ? 'O' : 'X';
}

// ---------- live connections ----------

// While a game is on, the page keeps a connection to it open: the server pushes each move, chat
// message and spectator count the moment it happens, and moves and messages go up the same way.
function connectGame(g) {
  const { session } = g;
  const path = session.watching ? api.spectatorPath(session.code) : api.playerPath(session.code, session.token);
  g.live = api.connect(path, {
    message: (msg) => onServerMessage(g, msg),
    status(s) {
      g.connection = s;
      if (g === cur) renderMeta();
      renderMyGames();
    },
    closed() {
      g.live = null;
      g.markReady();
      if (g.state && g.state.status === 'finished') return; // it was over anyway
      if (!g.state) { forget(g); return; } // reopened after it was deleted: nothing to show
      // The game no longer exists (expired, or the other player left before joining), or we
      // aren't allowed in (a spectator of a game that's private).
      g.state = { ...g.state, status: 'gone' };
      if (!session.watching) saveGames();
      if (g === cur) render();
      renderMyGames();
    },
  });
}

function onServerMessage(g, msg) {
  if (typeof msg.spectators === 'number' && msg.spectators !== g.spectators) {
    g.spectators = msg.spectators;
    if (g === cur) renderSpectators();
  }
  // Who has the game open right now (shown next to the names).
  if (msg.presence && typeof msg.presence === 'object') {
    g.presence = { X: msg.presence.X, O: msg.presence.O };
    if (g === cur && !msg.state) render(true);
  }
  // Which side we're on (random sides are only picked when the opponent joins).
  if (typeof msg.you === 'string' && !g.session.watching && msg.you !== g.session.role && (msg.you === 'X' || msg.you === 'O')) {
    g.session.role = msg.you;
    saveGames();
  }
  if (msg.type === 'typing' && !g.session.watching && msg.from !== g.session.role) setTheyType(g, msg.typing !== false);
  if (msg.now) setServerTime(msg.now);
  if (msg.receipts && !g.session.watching) {
    g.receipts = msg.receipts;
    if (g === cur && !msg.chat) renderChat();
  }
  if (msg.type === 'sync') g.seenSent = 0; // a new connection: say again how far I've read
  if (msg.chat && !g.session.watching) mergeChat(g, msg.chat);
  if (msg.state) applyState(g, msg.state);
}

function applyState(g, next) {
  const prev = g.state;
  // Ignore anything older than what we already have.
  if (prev && next.moves.length < prev.moves.length) return;
  if (JSON.stringify(next) === JSON.stringify(prev)) return;
  g.state = next;
  g.markReady();
  if (g.dropFor) {
    const name = g.dropFor;
    g.dropFor = null;
    if (isAccountGame(g, name) && !(social.signedIn() && social.user().username.toLowerCase() === name.toLowerCase())) {
      if (cur === g) { cur = null; saveFocus(); show('home'); }
      forget(g);
      return;
    }
  }
  if (g.pending && (!isMyTurn(g) || next.boards[g.pending.board][g.pending.cell])) g.pending = null;
  if (next.status === 'finished') gameOver(g);
  if (g === cur) render();
  if (prev && !onGameScreen(g)) announce(g, prev, next);
  renderMyGames();
}

// The game ended: nothing more to wait for. The server deletes it shortly after.
function gameOver(g) {
  if (g.live) g.live.close();
  g.live = null;
  g.connection = 'connecting';
  if (!g.session.watching) saveGames();
  if (g === cur) renderChat();
}

// Back to the tab: reconnect straight away if a connection dropped meanwhile.
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  unread = 0;
  updateTitle();
  for (const g of games.values()) if (g.live) g.live.reconnectNow();
  if (cur?.live) cur.live.reconnectNow();
  if (lobbyLive) lobbyLive.reconnectNow();
});

async function submitMove() {
  const g = cur;
  if (!g || !g.pending || g.busy || g.view !== null) return;
  if (g.session.bot) { if (isMyTurn(g)) playBotMove(g); return; }
  if (!g.live) return;
  g.busy = true;
  render();
  try {
    const { state: s } = await g.live.send({ type: 'move', board: g.pending.board, cell: g.pending.cell });
    g.pending = null;
    if (g === cur) $('#game-error').textContent = '';
    applyState(g, s);
  } catch (err) {
    // A move that ends the game: the final state arrives first and closes the connection, so the
    // reply never comes. Nothing went wrong.
    if (g.state?.status === 'active' && g === cur) $('#game-error').textContent = err.message;
  } finally {
    g.busy = false;
    if (g === cur) render();
  }
}

$('#submit-move').addEventListener('click', submitMove);

// ---------- pop-ups: something happened in a game you're not looking at ----------

// What changed, as an in-app notification ({ title, body }), or null if it's nothing worth
// interrupting you for.
function describeChange(g, prev, next) {
  if (g.session.watching) return null;
  const me = g.session.role;
  const them = opponentRole(g);
  const name = next.players[them].name || next.players[them].reservedFor || 'Your opponent';
  if (next.declined && !prev.declined) return { title: `${name} declined your invitation`, body: 'Tap to see the game.' };
  if (next.status === 'finished' && prev.status === 'active') {
    if (next.forfeitedBy) return next.forfeitedBy === me ? null : { title: `${name} left your game`, body: 'So you won! 🎉' };
    if (next.drawAgreed) return { title: `${name} accepted a draw`, body: 'The game ended in a draw.' };
    if (next.winner === 'draw') return { title: `Your game with ${name} is a draw`, body: 'No moves left.' };
    return next.winner === me
      ? { title: `You beat ${name}! 🎉`, body: 'Tap to see the final board.' }
      : { title: `${name} won your game`, body: 'Tap to see the final board.' };
  }
  if (next.status !== 'active') return null;
  const last = next.moves[next.moves.length - 1];
  if (next.moves.length > prev.moves.length && last && last.player === them) {
    return { title: `${name} played`, body: "It's your turn. Tap to jump back into the game." };
  }
  if (!prev.players[them].joined && next.players[them].joined) {
    return { title: next.players[them].reservedFor ? `${name} accepted your invitation` : `${name} joined your game`, body: next.turn === me && !next.sidePending ? "It's your turn." : 'Tap to go to the game.' };
  }
  if (next.drawOffer === them && prev.drawOffer !== them) return { title: `${name} offers a draw`, body: 'Tap to accept or decline.' };
  return null;
}

function announce(g, prev, next) {
  const card = describeChange(g, prev, next);
  if (card) showNotice(g, card);
}

// An in-app notification at the top of the screen (js/banner.js) that takes you to that game.
function showNotice(g, { title, body }) {
  const them = g.state?.players[opponentRole(g)];
  g.noticeChat = null; // mergeChat sets it when the notice is a chat message
  const open = () => { if (games.has(g.session.code)) openGame(g); };
  banner.show({
    key: `game-${g.session.code}`,
    title,
    body,
    user: them?.avatar ? { username: them.name, avatar: them.avatar } : { username: them?.name || '?' },
    onOpen: open,
    action: { label: 'Go to game', onClick: open },
  });
}

// ---------- the games you're playing, on the home screen ----------

// What the opponent's seat is called: their name once they've joined; until then the friend it's
// reserved for, "Friend" (a game for a friend, who names themselves when they join) or "Open seat"
// (a game for anyone).
function seatName(s, role) {
  const p = s.players[role];
  return p.name || p.reservedFor || (s.open ? 'Open seat' : 'Friend');
}

// A name in a player box over the board: just the name (it's the part that gets cut short with
// "…" when there isn't room), with "site creator" under it for the site's creator.
function playerName(name, creator) {
  if (creator) return social.nameWithCreatorTag(name);
  const s = document.createElement('span');
  s.className = 'pname-text';
  s.textContent = name;
  return s;
}

// One line about where a game stands, from your side.
function gameSummary(g) {
  const s = g.state;
  if (!s) return { text: 'Connecting…', kind: 'wait' };
  const me = g.session.role;
  const them = opponentRole(g);
  const name = s.players[them].name || s.players[them].reservedFor || 'your friend';
  if (s.status === 'gone' && s.declined) return { text: `${name} declined your invitation`, kind: 'over' };
  if (s.status === 'gone') return { text: s.players[them].joined ? `${name} left, so you won` : 'This game was closed', kind: 'over' };
  if (s.status === 'finished') {
    if (s.forfeitedBy) return { text: s.forfeitedBy === me ? 'You left, so you lost' : `${name} left, so you won`, kind: 'over' };
    if (s.drawAgreed) return { text: 'Draw agreed', kind: 'over' };
    if (s.winner === 'draw') return { text: "It's a draw", kind: 'over' };
    return { text: s.winner === me ? 'You won! 🎉' : `${name} won`, kind: 'over' };
  }
  if (!s.players[them].joined) return { text: s.open ? 'Waiting for someone to join' : `Waiting for ${name} to join`, kind: 'wait' };
  if (s.drawOffer === them) return { text: `${name} offers a draw`, kind: 'turn' };
  if (isMyTurn(g)) return { text: 'Your turn', kind: 'turn' };
  return { text: `${name}'s turn`, kind: 'wait' };
}

function renderMyGames() {
  const list = $('#my-games');
  const all = [...games.values()].filter((g) => !g.session.watching);
  $('#my-games-block').hidden = !all.length;
  $('#screen-home').classList.toggle('has-games', all.length > 0);
  list.replaceChildren();
  if (!all.length) return;
  // Your turn first, then waiting, then games that are over; newest code order otherwise kept.
  const rank = { turn: 0, wait: 1, over: 2 };
  const rows = all.map((g) => ({ g, sum: gameSummary(g) })).sort((a, b) => rank[a.sum.kind] - rank[b.sum.kind]);
  for (const { g, sum } of rows) {
    const s = g.state;
    const li = document.createElement('li');
    li.className = `lobby-item my-game${sum.kind === 'turn' ? ' is-turn' : ''}${sum.kind === 'over' ? ' is-over' : ''}`;
    const open = document.createElement('button');
    open.type = 'button';
    open.className = 'my-game-open';
    open.disabled = !s;
    const names = document.createElement('span');
    names.className = 'lobby-names';
    if (s) {
      const them = opponentRole(g);
      const opp = s.players[them];
      const mine = document.createElement('span');
      if (!s.sidePending) {
        mine.className = `mark mark-${g.session.role}`;
        mine.append(markSvg(g.session.role));
      }
      names.append(mine, ' vs ');
      if (opp.account) names.append(avatarEl({ username: opp.name, avatar: opp.avatar }, '20px'), ' ');
      names.append(seatName(s, them));
      if (opp.bot) {
        const tag = document.createElement('span');
        tag.className = 'meta';
        tag.textContent = ' (computer)';
        names.append(tag);
      }
    } else {
      names.append(`Game ${g.session.code}`);
    }
    const meta = document.createElement('span');
    meta.className = 'meta';
    const bits = [sum.text];
    if (s && s.status === 'active' && s.moves.length) bits.push(`${s.moves.length} move${s.moves.length === 1 ? '' : 's'}`);
    if (s && s.status === 'active' && g.connection !== 'live') bits.push('reconnecting…');
    meta.textContent = bits.join(' · ');
    const info = document.createElement('span');
    info.className = 'my-game-info';
    info.append(names, meta);
    open.append(info);
    if (g.unseen) {
      const badge = document.createElement('span');
      badge.className = 'badge';
      badge.textContent = g.unseen > 99 ? '99+' : g.unseen;
      badge.title = `${g.unseen} new message${g.unseen === 1 ? '' : 's'}`;
      open.append(badge);
    }
    const label = document.createElement('span');
    label.className = `btn btn-small${sum.kind === 'turn' ? ' btn-primary' : ''}`;
    label.textContent = sum.kind === 'turn' ? 'Play' : sum.kind === 'over' ? 'See board' : 'Open';
    open.append(label);
    open.addEventListener('click', () => openGame(g));
    li.append(open);
    // A game that's over can be cleared from the list.
    if (sum.kind === 'over') {
      const x = document.createElement('button');
      x.type = 'button';
      x.className = 'my-game-x';
      x.setAttribute('aria-label', 'Remove from the list');
      x.title = 'Remove from the list';
      x.textContent = '×';
      x.addEventListener('click', () => forget(g));
      li.append(x);
    }
    list.append(li);
  }
}

// ---------- looking back through the moves of the game on screen ----------

// Every position of the game so far: before any move, after the first, and so on.
function positions(g) {
  const moves = g.state.moves;
  if (!g.positions || g.positions.length > moves.length + 1) g.positions = [newBoardState()];
  while (g.positions.length <= moves.length) {
    const m = moves[g.positions.length - 1];
    try {
      g.positions.push(applyMove(g.positions[g.positions.length - 1], m.board, m.cell));
    } catch {
      break;
    }
  }
  return g.positions;
}

// Show move `to` (0: the empty board). The latest move goes back to the live game.
function stepReview(to) {
  const g = cur;
  if (!g || !g.state) return;
  const n = g.state.moves.length;
  const from = g.view === null ? n : g.view;
  const index = Math.max(0, Math.min(n, to));
  if (index === from) return;
  g.view = index === n ? null : index;
  render(index !== from + 1); // only a single step forward animates
}

// Moving through the moves yourself stops the play button.
const byHand = (step) => (to) => { stopAutoplay(); step(to); };
const reviewByHand = byHand(stepReview);
$('#review-first').addEventListener('click', () => reviewByHand(0));
$('#review-prev').addEventListener('click', () => reviewByHand((cur.view ?? cur.state.moves.length) - 1));
$('#review-next').addEventListener('click', () => reviewByHand((cur.view ?? cur.state.moves.length) + 1));
$('#review-last').addEventListener('click', () => reviewByHand(Infinity));
$('#review-live').addEventListener('click', () => reviewByHand(Infinity));
$('#review-slider').addEventListener('input', (e) => reviewByHand(Number(e.target.value)));
$('#review-play').addEventListener('click', () => toggleAutoplay('review'));

// ---------- the play button: plays the game out one move at a time ----------

const AUTOPLAY_MS = 300; // how long each move stays on screen
// 'review': the game you're in (or watching); 'replay': a game from your history.
const AUTOPLAY = {
  review: { at: () => cur.view ?? cur.state.moves.length, end: () => cur.state.moves.length, step: (i) => stepReview(i), owner: () => cur, screen: 'game' },
  replay: { at: () => replay.index, end: () => replay.states.length - 1, step: (i) => stepReplay(i), owner: () => replay, screen: 'replay' },
};
let autoplay = null; // { kind, owner, timer }

function toggleAutoplay(kind) {
  if (autoplay && autoplay.kind === kind) { stopAutoplay(); return; }
  stopAutoplay();
  const p = AUTOPLAY[kind];
  const owner = p.owner();
  if (!owner || p.end() === 0) return;
  // Already at the end: start again from the empty board.
  if (p.at() >= p.end()) p.step(0);
  autoplay = { kind, owner, timer: setInterval(autoplayTick, AUTOPLAY_MS) };
  showAutoplay();
}

function autoplayTick() {
  const p = AUTOPLAY[autoplay.kind];
  // Left the screen, or switched to another game: stop.
  if (p.owner() !== autoplay.owner || $(`#screen-${p.screen}`).hidden) { stopAutoplay(); return; }
  const next = p.at() + 1;
  if (next <= p.end()) p.step(next);
  if (next >= p.end()) stopAutoplay();
}

function stopAutoplay() {
  if (!autoplay) return;
  clearInterval(autoplay.timer);
  autoplay = null;
  showAutoplay();
}

// The play button turns into a pause button while it's playing.
function showAutoplay() {
  for (const kind of Object.keys(AUTOPLAY)) {
    const btn = $(`#${kind}-play`);
    const playing = autoplay?.kind === kind;
    btn.classList.toggle('playing', playing);
    btn.title = playing ? 'Pause' : 'Play through the moves';
    btn.setAttribute('aria-label', btn.title);
  }
}

// ---------- keyboard: arrow keys pick a square, Enter plays it ----------

const KEY_DIRS = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] };

// Where a square sits on the whole 9 × 9 grid: [row, column].
const gridPos = ({ board, cell }) => [Math.floor(board / 3) * 3 + Math.floor(cell / 3), (board % 3) * 3 + (cell % 3)];

function legalCells() {
  const state = cur.state;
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
  const pending = cur.pending;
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
  cur.pending = best;
  render();
}

document.addEventListener('keydown', (e) => {
  if ($('#screen-game').hidden || !cur || !cur.state) return;
  if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
  const target = e.target instanceof Element ? e.target : null;
  // Typing in the chat, or a button other than a square has the focus: leave the keys alone.
  if (target?.closest('input, textarea, select, [contenteditable]')) return;
  const g = cur;
  const n = g.state.moves.length;
  // Looking back through the moves (or able to: it's not your turn): ← and → step through them,
  // Home and End jump to the start and back to now, Esc goes back to now.
  if (g.view !== null || (!isMyTurn(g) && n && e.key === 'ArrowLeft')) {
    const at = g.view ?? n;
    const to = { ArrowLeft: at - 1, ArrowRight: at + 1, Home: 0, End: n, Escape: n }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    reviewByHand(to);
    return;
  }
  if (g.session.watching) return;
  if (KEY_DIRS[e.key]) {
    if (!isMyTurn(g) || g.busy) return;
    e.preventDefault(); // don't scroll the page
    moveSelection(KEY_DIRS[e.key]);
  } else if (e.key === 'Enter') {
    if (target?.closest('button, a, summary') && !target.closest('.cell')) return;
    if (!g.pending || !isMyTurn(g) || g.busy) return;
    e.preventDefault();
    submitMove();
  } else if (e.key === 'Escape' && g.pending && !g.busy) {
    g.pending = null;
    render();
  }
});
$('#clear-move').addEventListener('click', () => { if (cur) { cur.pending = null; render(); } });

$('#board').addEventListener('click', (e) => {
  const cellEl = e.target.closest('.cell');
  const g = cur;
  if (!cellEl || !g || g.view !== null || !isMyTurn(g) || g.busy) return;
  const board = Number(cellEl.dataset.board);
  const cell = Number(cellEl.dataset.cell);
  if (!isLegalMove(g.state, board, cell)) return;
  g.pending = g.pending && g.pending.board === board && g.pending.cell === cell ? null : { board, cell };
  render();
});

// ---------- rendering ----------

// still: marks that appear now don't animate (switching games, or jumping through the moves).
function render(still = false) {
  if (!cur || !cur.state) return;
  const g = cur;
  const { session, state } = g;
  const me = session.role;
  const them = opponentRole();
  const reviewing = g.view !== null;
  const myTurn = isMyTurn() && !reviewing;

  const watching = Boolean(session.watching);

  // Share box: host sees the code until the opponent joins.
  $('#share').hidden = watching || !(!state.players[them].joined && state.status === 'active');
  $('#share-code').textContent = session.code;
  if (state.open) {
    $('#share-label').textContent = 'Listed in the lobby. You can also send this code';
  } else {
    $('#share-label').textContent = state.players[them].reservedFor
      ? `Invitation sent to ${state.players[them].reservedFor}. Only they can join with this code`
      : 'Send this code to your friend';
  }
  $('#chat').hidden = watching || Boolean(session.bot);
  renderSpectators();

  // Random sides not picked yet: there's no X or O to show until the opponent joins.
  $('#player-X').parentElement.hidden = Boolean(state.sidePending);
  const shown = reviewing ? positions(g)[g.view] : state;
  for (const role of ['X', 'O']) {
    const el = $(`#player-${role}`);
    el.querySelector('.pname').replaceChildren();
    if (state.players[role].account) el.querySelector('.pname').append(avatarEl({ username: state.players[role].name, avatar: state.players[role].avatar }, '22px'), ' ');
    if (state.players[role].bot) el.querySelector('.pname').append(computerName(state.players[role].name));
    else el.querySelector('.pname').append(playerName(seatName(state, role), state.players[role].account && isCreator(state.players[role].name)));
    if (role !== me) {
      const here = presenceDot(g, role);
      if (here) el.querySelector('.pname').append(here);
    }
    el.classList.toggle('empty-seat', !state.players[role].joined);
    if (state.players[role].rating != null) el.querySelector('.pname').append(' ', ratingPill(state.players[role].rating));
    if (role === me) {
      const you = document.createElement('span');
      you.className = 'you';
      you.textContent = ' (you)';
      el.querySelector('.pname').append(you);
    }
    el.classList.toggle('turn', shown.status === 'active' && shown.turn === role && (reviewing || (state.status === 'active' && bothJoined(state))));
  }

  $('#status').textContent = statusText(me, them, myTurn);
  renderResult(me);
  if (reviewing) {
    $('#status').className = 'status reviewing';
    $('#status').textContent = reviewText(g);
  }
  renderRatingChange();
  renderStakes();
  renderDrawOffer();

  renderGameReview();
  renderBoard(myTurn, still);
  renderReview();

  $('#submit-move').disabled = !g.pending || g.busy || !myTurn;
  $('#submit-move').textContent = g.busy ? 'Submitting…' : 'Submit move';
  $('#clear-move').disabled = !g.pending || g.busy;
  $('#submit-move').hidden = $('#clear-move').hidden = reviewing;
  $('#review-live').hidden = !reviewing;
  document.querySelector('.actions').hidden = !reviewing && (watching || state.status !== 'active');
  $('#leave').textContent = watching ? 'Back to lobby' : state.status === 'active' ? 'Leave game' : 'Back to home';
  // Offer a draw: both players in, no offer already open. Once per position.
  const bothIn = state.players.X.joined && state.players.O.joined;
  $('#offer-draw').hidden = watching || Boolean(session.bot) || state.status !== 'active' || !bothIn || Boolean(state.drawOffer);
  $('#bot-again').hidden = !session.bot || state.status === 'active';
  const offeredHere = (state.drawOfferedAt || {})[me] === state.moves.length;
  $('#offer-draw').disabled = offeredHere || g.drawBusy;
  $('#offer-draw').title = offeredHere ? 'You can offer again after the next move' : '';
  // Over, and saved to your history: watch it again.
  $('#replay-this').hidden = watching || state.status !== 'finished' || !state.historyId || !social.signedIn();
  $('#close-game').title = watching ? 'Stop watching' : state.status === 'active' ? 'Close (the game keeps going)' : 'Close';
  $('#close-game').setAttribute('aria-label', $('#close-game').title);
  updateChatEnabled();

  renderMeta();
}

// The computer's name over the board, with "computer" on a small line under it.
function computerName(name) {
  const box = document.createElement('span');
  box.className = 'name-stack';
  const n = document.createElement('span');
  n.className = 'name-stack-name';
  n.textContent = name;
  const tag = document.createElement('span');
  tag.className = 'creator-tag';
  tag.textContent = 'computer';
  box.append(n, tag);
  return box;
}

// ---------- the review at the end of a game (js/review.js) ----------

// Any game that's over with at least one move played gets a review: every move graded, with the
// better move shown on the board. Picking a move in the review list steps the board to it.
const reviewable = (s) => Boolean(s && s.moves.length && (s.status === 'finished' || s.status === 'gone'));

// On a wide screen the note about the move on the board (its grade and why) sits beside the board,
// at the top of the column with the review. On phones and narrow windows it stays under the board.
const wideScreen = window.matchMedia('(min-width: 1000px)');
function placeReviewNote() {
  const note = $('#game-review-note');
  if (wideScreen.matches) $('#screen-game .side').prepend(note);
  else $('#screen-game .board-area').after(note);
}
wideScreen.addEventListener('change', placeReviewNote);
placeReviewNote();
const gameReview = reviewPanel($('#game-review'), $('#game-review-note'), {
  onPick: (i) => reviewByHand(i),
  // The review of the move on the board just arrived: draw its better move.
  onResult: (i) => { if (cur && reviewable(cur.state) && (cur.view ?? cur.state.moves.length) === i) renderBoard(false, true); },
});

function renderGameReview() {
  const g = cur;
  const s = g.state;
  const on = reviewable(s);
  document.querySelector('.app').classList.toggle('has-review', on);
  if (!on) { gameReview.hide(); return; }
  gameReview.show(`${g.session.code}:${s.moves.length}`, s.moves, { X: s.players.X.name, O: s.players.O.name }, g.session.watching ? null : g.session.role);
  gameReview.select(g.view ?? s.moves.length);
}

// Whether a player is here: a small dot right after their name, green when they're looking at
// the game and grey when they aren't (it's closed, or open but hidden: another tab, the app in
// the background, a locked phone). Hovering over it says which. Only while the game is going and
// they've joined, and never after your own name.
const PRESENCE_TITLE = { online: 'Online: looking at the game right now', away: 'Away: has the game open, but not on screen', offline: "Offline: doesn't have the game open" };
function presenceDot(g, role) {
  const { state } = g;
  const status = g.presence && g.presence[role];
  if (!PRESENCE_TITLE[status] || state.status !== 'active' || !state.players[role].joined) return null;
  const dot = document.createElement('span');
  dot.className = `presence presence-game ${status}`;
  dot.title = PRESENCE_TITLE[status];
  dot.setAttribute('role', 'img');
  dot.setAttribute('aria-label', status === 'online' ? 'online' : status === 'away' ? 'away' : 'offline');
  return dot;
}

// "(they're offline)" after "Waiting for Bob to move…", so you know whether to wait.
function awayNote(role) {
  const status = cur.presence && cur.presence[role];
  if (status === 'away') return ' They have the game open but are looking at something else.';
  if (status === 'offline') return " They don't have the game open right now.";
  return '';
}

// The slider under the board: every move so far, the latest on the right.
function renderReview() {
  const g = cur;
  const n = g.state.moves.length;
  const at = g.view ?? n;
  $('#review').hidden = n === 0;
  $('#review').classList.toggle('reviewing', g.view !== null);
  $('#review-slider').max = n;
  $('#review-slider').value = at;
  $('#review-slider').setAttribute('aria-valuetext', at === n ? `Move ${n}, the current position` : at === 0 ? 'Start of the game' : `Move ${at} of ${n}`);
  $('#review-first').disabled = $('#review-prev').disabled = at === 0;
  $('#review-last').disabled = $('#review-next').disabled = at === n;
}

// What the status line says while you're looking back at an earlier move.
function reviewText(g) {
  const n = g.state.moves.length;
  if (g.view === 0) return `Start of the game · ${n} move${n === 1 ? '' : 's'} played`;
  const move = g.state.moves[g.view - 1];
  return `Move ${g.view} of ${n}: ${g.state.players[move.player].name} (${move.player})`;
}

// When the game ends, the status line becomes a banner in the result's colour, and a win
// (or, for a spectator, any win) gets confetti. Only when we see it end, not on a reload.
let lastStatus = null;
function renderResult(me) {
  const { session, state } = cur;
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
  const { session, state, pending } = cur;
  if (session.watching) return watchStatusText();
  const themName = state.players[them].name || state.players[them].reservedFor || 'your friend';
  if (state.status === 'gone' && state.declined) return `${themName} declined your invitation.`;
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
  if (session.bot) return `${themName} is thinking…`;
  return `Waiting for ${themName} to move…${awayNote(them)}`;
}

// What a spectator sees above the board.
function watchStatusText() {
  const { state } = cur;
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
  const state = cur?.state;
  $('#spectators').hidden = !state || !state.watchable || cur.spectators === null;
  $('#spectator-count').textContent = cur?.spectators ?? 0;
}

// After a rated game: how the ratings moved.
function renderRatingChange() {
  const { session, state } = cur;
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
  const { session, state } = cur;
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

let drawKey = null;

function renderDrawOffer() {
  const g = cur;
  const { session, state } = g;
  const el = $('#draw-offer');
  const offer = state.status === 'active' && !session.watching ? state.drawOffer : null;
  el.hidden = !offer;
  const key = offer ? `${session.code}:${offer}:${state.moves.length}:${g.drawBusy}` : null;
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
  decline.disabled = g.drawBusy;
  decline.addEventListener('click', () => drawAction('decline'));
  const accept = document.createElement('button');
  accept.type = 'button';
  accept.className = 'btn btn-small btn-primary';
  accept.textContent = 'Accept draw';
  accept.disabled = g.drawBusy;
  accept.addEventListener('click', () => drawAction('accept'));
  buttons.append(decline, accept);
  el.append(text, buttons);
}

async function drawAction(action) {
  const g = cur;
  if (!g || !g.live || g.drawBusy) return;
  g.drawBusy = true;
  render();
  try {
    const { state: s } = await g.live.send({ type: 'draw', action });
    if (g === cur) $('#game-error').textContent = '';
    applyState(g, s);
  } catch (err) {
    // Accepting ends the game, which closes the connection before the reply arrives.
    if (g.state?.status === 'active' && g === cur) $('#game-error').textContent = err.message;
  } finally {
    g.drawBusy = false;
    if (g === cur) render();
  }
}

$('#offer-draw').addEventListener('click', () => {
  if (!confirm(`Offer ${cur.state.players[opponentRole()].name} a draw? If they accept, the game ends in a draw.`)) return;
  drawAction('offer');
});
$('#replay-this').addEventListener('click', () => {
  openReplay(cur.state.historyId, 'game').catch((err) => { $('#game-error').textContent = err.message; });
});

function renderMeta() {
  if (!cur) return;
  const { session, state, connection } = cur;
  if (session.bot) {
    $('#meta').textContent = `Against the computer · ${botName(session.bot)} · never rated`;
    return;
  }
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

// The game on screen, or (looking back through the moves) the position after move `view`.
function renderBoard(myTurn, still = false) {
  const g = cur;
  const { session, state } = g;
  const at = g.view ?? state.moves.length;
  const hint = reviewable(state) ? gameReview.hint(at) : null;
  // Showing the better move's line: the board as it was before the move.
  const shown = hint?.back ? positions(g)[at - 1] : g.view === null ? state : positions(g)[g.view];
  drawBoard($('#board'), shown, {
    key: `${session.code}:${session.role || 'watch'}`,
    playable: myTurn && !g.busy ? playableBoards(state) : [],
    pending: myTurn ? g.pending : null,
    role: session.role,
    interactive: true,
    still: still || Boolean(hint?.back),
    hint,
  });
  $('#board').classList.toggle('reviewing', g.view !== null);
}

// Draws a game state into a .big-board element.
//   key          which game this is: when it changes, nothing already on the board animates
//   playable     boards to highlight as playable (yours, on your turn)
//   pending      { board, cell } you've selected but not submitted
//   role         your mark, for the selected square and the hover preview
//   interactive  squares are buttons (the live game) rather than plain boxes (a replay)
//   still        new marks appear without animating (a replay jumping several moves)
//   hint         from the game review: { best, role, grade, line, back }. The last move is
//                outlined in its grade's colour, and the better move (if there was one) shown
//                faintly, ringed. line: likely moves to come, [{ board, cell, role, n }], shown as
//                faint numbered marks. back: the board is the position before the move reviewed
//                (to show the better move's line), so the last move isn't outlined.
function drawBoard(boardEl, st, { key, playable = [], pending: selected = null, role = null, interactive = false, still = false, hint = null }) {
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
        if (last && last.board === b && last.cell === c) {
          cell.classList.add('last');
          if (hint && !hint.back) cell.classList.add('graded', `grade-${hint.grade}`);
        }
      } else if (hint?.line?.some((s) => s.board === b && s.cell === c)) {
        const step = hint.line.find((s) => s.board === b && s.cell === c);
        const mark = markSvg(step.role, false);
        mark.classList.add('line-mark');
        const num = document.createElement('span');
        num.className = 'line-num';
        num.textContent = step.n;
        cell.append(mark, num);
        cell.classList.add(step.role, 'line-step');
        if (step.n === 1 && hint.back) cell.classList.add('hint');
        cell.title = hint.back && step.n === 1 ? 'The better move' : `Likely move ${step.n}`;
      } else if (hint?.best && hint.best.board === b && hint.best.cell === c) {
        const mark = markSvg(hint.role, false);
        mark.classList.add('hint-mark');
        cell.append(mark);
        cell.classList.add(hint.role, 'hint');
        cell.title = 'The better move';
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
        cell.setAttribute('aria-label', `Board ${b + 1}, square ${c + 1}: ${value || 'empty'}${cell.title ? ` (${cell.title.toLowerCase()})` : ''}`);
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
  stopAutoplay();
  replay = { game, states, index: 0, from };
  $('#replay-slider').max = states.length - 1;
  show('replay');
  if (game.moves.length) replayReview.show(`replay:${game.id}`, game.moves, { X: game.X.name, O: game.O.name }, game.you);
  else replayReview.hide();
  renderReplay(true);
}

const replayReview = reviewPanel($('#replay-review'), $('#replay-review-note'), {
  onPick: (i) => replayByHand(i),
  onResult: (i) => { if (replay && replay.index === i && !$('#screen-replay').hidden) renderReplay(true); },
});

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
    name.replaceChildren(playerName(game[role].name, game[role].rating != null && isCreator(game[role].name)));
    if (game[role].rating != null) name.append(' ', ratingPill(game[role].rating));
    if (role === me) {
      const you = document.createElement('span');
      you.className = 'you';
      you.textContent = ' (you)';
      name.append(you);
    }
    el.classList.toggle('turn', !atEnd && st.status === 'active' && st.turn === role);
  }

  replayReview.select(index);
  const hint = replayReview.hint(index);
  drawBoard($('#replay-board'), hint?.back ? states[index - 1] : st, { key: `replay:${game.id}`, still: still || Boolean(hint?.back), hint });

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
  $('#replay-play').disabled = last === 0;
  const when = new Date(game.endedAt).toLocaleString(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' });
  $('#replay-meta').textContent = `${when} · ${game.rated ? 'rated' : 'unrated'}`;
}

const replayByHand = byHand(stepReplay);
$('#replay-first').addEventListener('click', () => replayByHand(0));
$('#replay-prev').addEventListener('click', () => replayByHand(replay.index - 1));
$('#replay-next').addEventListener('click', () => replayByHand(replay.index + 1));
$('#replay-last').addEventListener('click', () => replayByHand(Infinity));
$('#replay-slider').addEventListener('input', (e) => replayByHand(Number(e.target.value)));
$('#replay-play').addEventListener('click', () => toggleAutoplay('replay'));
$('#replay-back').addEventListener('click', () => {
  stopAutoplay();
  const from = replay?.from || 'account';
  replay = null;
  // 'dm:<username>': opened from a game invitation in that conversation.
  if (from.startsWith('dm:')) { social.openDmSoon(from.slice(3)); return; }
  show(from === 'game' && cur ? 'game' : from === 'game' ? 'home' : from);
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
  replayByHand(to);
});

// ---------- chat ----------

// Unread game chat, plus new messages and friend requests.
function updateTitle() {
  const n = unread + social.unreadTotal();
  document.title = n ? `(${n}) ${BASE_TITLE}` : BASE_TITLE;
}

// `list` is the server's full message list for game `g`.
function mergeChat(g, list) {
  const known = g.chat.length ? g.chat[g.chat.length - 1].id : 0;
  const fresh = list.filter((m) => m.id > known && m.from !== g.session.role && !m.unsent);
  const first = !g.chatLoaded; // the messages already there when the connection opened
  if (fresh.length) setTheyType(g, false); // their message arrived: they've stopped typing
  g.chat = list;
  g.chatLoaded = true;
  if (fresh.length && !first && document.hidden) {
    unread += fresh.length;
    updateTitle();
  }
  if (fresh.length && !first && !onGameScreen(g)) {
    g.unseen += fresh.length;
    const m = fresh[fresh.length - 1];
    showNotice(g, { title: g.state?.players[m.from].name || 'Your opponent', body: m.text });
    g.noticeChat = m.id;
    renderMyGames();
  }
  // The message in this game's in-app notification was unsent: the notification goes too.
  if (g.noticeChat && list.some((m) => m.id === g.noticeChat && m.unsent)) {
    g.noticeChat = null;
    banner.hide(`game-${g.session.code}`);
  }
  if (g === cur) renderChat();
  sendSeen(g);
}

// Tell the opponent how far I've read in the chat ("Read"): only messages somebody is really
// looking at, in the chat itself (attention.js). On a phone it's under the board, so you may have
// to scroll down to it.
function sendSeen(g) {
  if (!g?.live || g.session.watching || !onGameScreen(g) || !someoneHere()) return;
  const fromThem = g.chat.filter((m) => m.from !== g.session.role);
  const seen = chatReplies.lastRead(lastSeen(chatReplies.log()), fromThem, g.seenSent);
  const theirs = fromThem.filter((m) => m.id <= seen);
  const last = theirs.length ? theirs[theirs.length - 1].id : 0;
  if (last <= g.seenSent) return;
  g.seenSent = last;
  g.live.notify({ type: 'seen', chatId: last, read: true });
}
onLook(() => sendSeen(cur));
slideForTimes($('#chat-log'));

// Unsending and editing my chat messages (js/message-edit.js).
const chatTools = messageTools({
  log: () => chatReplies.log(),
  redraw: () => renderChat(),
  error: (text) => { $('#chat-error').textContent = text; },
});

// Replies in the chat (js/replies.js).
const chatReplies = replyTools({
  log: $('#chat-log'),
  input: $('#chat-input'),
  redraw: () => renderChat(),
  find: (id) => cur?.chat.find((m) => m.id === id),
});

// The message a thread started from, as the line above a reply shows it.
function chatQuote(g, m) {
  const first = g.chat.find((x) => x.id === m.replyTo);
  if (!first) return { gone: true };
  const mine = first.from === g.session.role;
  return { unsent: first.unsent, text: first.text, mine, side: first.from, who: mine ? 'you' : (g.state?.players[first.from].name || 'your opponent') };
}

// A message of game g's chat, as message-edit.js wants it.
function chatMessage(g, m, open) {
  const send = async (request) => {
    if (!g.live) throw new Error('The game is over');
    mergeChat(g, (await g.live.send({ ...request, chatId: m.id })).chat);
  };
  return {
    key: `chat-${g.session.code}-${m.id}`,
    m,
    mine: m.from === g.session.role,
    open,
    who: g.state?.players[m.from].name || 'Your opponent',
    latest: () => (g === cur ? g.chat.find((x) => x.id === m.id) : undefined),
    change: (fields) => {
      g.chat = g.chat.map((x) => (x.id === m.id ? { ...x, ...fields } : x));
      if (g === cur) renderChat();
    },
    edit: (text) => send({ type: 'edit', text }),
    unsend: () => send({ type: 'unsend' }),
  };
}

// all: redraw from scratch and scroll to the end (another game was put on screen).
function renderChat(all = false) {
  if (!cur || cur.session.watching) return;
  const g = cur;
  const { chat, outbox } = cur;

  // Don't show a sent message twice while its confirmation is still on the way.
  const lastId = chat.length ? chat[chat.length - 1].id : 0;
  const waiting = outbox.filter((o) => !chat.some((m) => m.id > o.afterId && m.from === o.from && m.text === o.text));

  const redrawn = chatTools.beforeRedraw();
  const list = [...chat, ...waiting];
  const toEnd = all || waiting.length > 0 || lastId === 0;
  drawChat(g, $('#chat-log'), list, toEnd);
  const thread = chatReplies.pick(list);
  if (thread) drawChat(g, chatReplies.log(), thread, toEnd, true);
  redrawn();
  if (all) { $('#chat-error').textContent = ''; $('#game-error').textContent = ''; }

  renderTyping();
  updateChatEnabled();
}

// Fills a box with messages: the chat, or the thread open over it (inThread).
function drawChat(g, log, list, toEnd, inThread = false) {
  const { session, state, chat } = g;
  const nearBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
  const previousTop = log.scrollTop;
  log.replaceChildren();
  if (!list.length) {
    const empty = document.createElement('li');
    empty.className = 'chat-empty';
    empty.textContent = 'Say hi to your opponent.';
    log.append(empty);
  }
  const got = g.receipts[opponentRole(g)] || { read: 0, readAt: null };
  const receipts = receiptLabels(chat.filter((m) => m.from === session.role && !m.unsent)
    .map((m) => ({ id: m.id, read: m.id <= got.read, readAt: got.readAt })));
  let before = null; // when the message above was sent
  list.forEach((m, i) => {
    const mine = m.from === session.role;
    const at = m.at ? new Date(m.at) : new Date();
    const stamped = needsStamp(at, before);
    if (stamped) log.append(stampLine(at));
    before = at;
    const open = !m.pending && state?.status === 'active';
    const x = m.pending ? null : chatMessage(g, m, open);
    if (m.unsent) { log.append(chatTools.unsentLine(x)); return; }
    // Consecutive messages from the same person share one name label.
    const continued = i > 0 && !stamped && !list[i - 1].unsent && list[i - 1].from === m.from && (inThread || !m.replyTo);
    const prev = stamped ? null : list[i - 1];
    const lead = m.replyTo && !inThread ? chatReplies.lead(m, prev, mine, prev?.from === session.role, () => chatQuote(g, m)) : null;
    if (lead) log.append(lead);
    const li = document.createElement('li');
    li.className = `msg from-${m.from}${mine ? ' mine' : ''}${m.pending ? ' sending' : ''}${continued ? ' continued' : ''}`;
    if (!m.pending) li.dataset.id = m.id;
    li.dataset.time = timeText(at);
    if (!continued && !lead) {
      const name = document.createElement('div');
      name.className = 'msg-name';
      name.textContent = state ? state.players[m.from].name : m.from;
      li.append(name);
    }
    if (open) li.classList.add('can-reply');
    const editor = x && inThread === Boolean(chatReplies.thread()) && chatTools.editor(x);
    if (editor) {
      li.classList.add('being-edited');
      li.append(editor);
      log.append(li);
      return;
    }
    const text = document.createElement('p');
    text.className = 'msg-text';
    text.title = at.toLocaleString();
    text.textContent = m.text;
    sizeEmoji(text, m.text);
    // Reactions ({ X?: emoji, O?: emoji }): double-tap or right-click a message to react, while
    // the game is on (not to one still being sent).
    const current = () => (m.reactions || {})[session.role] || '';
    const pick = (emoji) => reactToChat(g, m, emoji);
    const actions = () => [...(open ? chatReplies.actions(m) : []), ...chatTools.actions(x, text)];
    if (open) reactable(text, { key: x.key, current, pick, actions, focusable: true });
    const pill = reactionsPill(Object.entries(m.reactions || {}).map(([role, emoji]) => ({
      emoji,
      mine: role === session.role,
      who: role === session.role ? 'You' : (state?.players[role].name || 'Your opponent'),
    })), open ? () => openPicker(text, current(), pick, actions()) : null);
    if (pill) { text.append(pill); li.classList.add('has-reactions'); }
    li.append(text);
    if (x) chatTools.addEdits(x, li, text);
    if (!inThread) chatReplies.addCount(li, m, list);
    if (receipts.has(m.id)) { li.append(receiptLine(receipts.get(m.id))); li.classList.add('has-receipt'); }
    log.append(li);
  });
  log.scrollTop = toEnd || nearBottom ? log.scrollHeight : previousTop;
}

// React to a chat message (emoji '' takes mine off). It shows at once, and goes back if the
// server says no.
async function reactToChat(g, m, emoji) {
  if (!g || !g.live || g.session.watching) return;
  const role = g.session.role;
  const set = (reactions) => {
    g.chat = g.chat.map((x) => (x.id === m.id ? { ...x, reactions } : x));
    if (g === cur) renderChat();
  };
  const before = m.reactions || {};
  const next = { ...before };
  delete next[role];
  if (emoji) next[role] = emoji;
  set(next);
  $('#chat-error').textContent = '';
  try {
    const { chat: list } = await g.live.send({ type: 'react', chatId: m.id, emoji });
    mergeChat(g, list);
  } catch (err) {
    set(before);
    if (g === cur) $('#chat-error').textContent = err.message;
  }
}

// "Bob is typing" under the chat of the game on screen.
function renderTyping() {
  const el = $('#chat-typing');
  el.replaceChildren();
  if (!cur || cur.session.watching || !cur.theyType || !cur.state) return;
  const dots = document.createElement('span');
  dots.className = 'typing-dots';
  dots.setAttribute('aria-hidden', 'true');
  dots.append(document.createElement('i'), document.createElement('i'), document.createElement('i'));
  el.append(dots, `${cur.state.players[opponentRole(cur)].name || 'Your opponent'} is typing`);
}

function setTheyType(g, typing) {
  clearTimeout(g.theyType);
  g.theyType = typing ? setTimeout(() => setTheyType(g, false), TYPING_SHOW_MS) : null;
  if (g === cur) renderTyping();
}

// Tell the opponent I'm typing (again every few seconds while I am), or that I stopped.
function sendTyping(g, on) {
  if (!g || !g.live || g.session.watching) return;
  if (on) {
    if (Date.now() - g.typingSentAt < TYPING_SEND_MS) return;
    g.typingSentAt = Date.now();
    g.live.notify({ type: 'typing', typing: true });
  } else if (g.typingSentAt) {
    g.typingSentAt = 0;
    g.live.notify({ type: 'typing', typing: false });
  }
}
$('#chat-input').addEventListener('input', (e) => { sizeTyped(e.target); sendTyping(cur, Boolean(e.target.value.trim())); });
$('#chat-input').addEventListener('blur', () => sendTyping(cur, false));

// Chat closes when the game ends.
function updateChatEnabled() {
  const open = Boolean(cur?.state && cur.state.status === 'active');
  $('#chat-input').disabled = !open;
  $('#chat-input').placeholder = !open ? 'Game over' : chatReplies.thread() ? 'Reply' : 'Message…';
  $('#chat-form button').disabled = !open;
}

$('#chat-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const g = cur;
  const input = $('#chat-input');
  const text = input.value.trim();
  if (!text || !g || g.session.watching || g.state?.status !== 'active' || !g.live) return;
  input.value = '';
  sizeTyped(input);
  $('#chat-error').textContent = '';
  g.typingSentAt = 0; // the message itself tells them I stopped typing

  const thread = chatReplies.thread();
  const replyTo = chatReplies.target(g.chat);
  const local = {
    id: `local-${++localId}`,
    from: g.session.role,
    text,
    pending: true,
    ...(thread ? { replyTo: thread } : {}),
    afterId: g.chat.length ? g.chat[g.chat.length - 1].id : 0,
  };
  g.outbox.push(local);
  renderChat();
  try {
    const { chat: list } = await g.live.send({ type: 'chat', text, ...(replyTo ? { replyTo } : {}) });
    g.outbox = g.outbox.filter((m) => m !== local);
    mergeChat(g, list);
  } catch (err) {
    g.outbox = g.outbox.filter((m) => m !== local);
    if (g === cur) {
      chatReplies.putBack(text, thread);
      $('#chat-error').textContent = err.message;
      renderChat();
    }
  }
});

// ---------- join link invite ----------

// When the join form is opened from a link, look the game up and show who it's against.
let inviteCode = null;

// Logged in: "Joining as mike 1200" instead of a name to type.
function renderJoiningAs() {
  const el = $('#joining-as');
  el.hidden = !social.signedIn();
  if (el.hidden) return;
  $('#join-name-field').hidden = true;
  const b = document.createElement('strong');
  b.textContent = social.user().username;
  el.replaceChildren('Joining as ', b, ' ', ratingPill(social.user().rating));
}

function resetJoinInvite() {
  inviteCode = null;
  $('#join-name-field').hidden = true;
  renderJoiningAs();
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
  const hostAccount = s.players[hostRole].account ? host.toLowerCase() : null;
  renderJoiningAs();
  if (games.has(code)) $('#join-error').textContent = "You're already playing this game. Press Join to go to it.";
  else if (social.signedIn() && hostAccount === me.username.toLowerCase()) $('#join-error').textContent = "This is your own game: you can't play against yourself. Send the code to someone else.";
  else if (s.status !== 'active') $('#join-error').textContent = 'This game is already over.';
  else if (s.players[guestRole].joined) $('#join-error').textContent = 'Someone already joined this game.';
  else if (reserved && (!social.signedIn() || me.username.toLowerCase() !== reserved.toLowerCase())) {
    $('#join-error').textContent = `This game is for ${reserved}. Log in as ${reserved} to join.`;
  } else if (wantsRated(s) && !social.signedIn()) {
    $('#join-error').textContent = 'This is a rated game, so only players who are logged in can join. Log in to play it.';
  } else if (!social.signedIn()) {
    // Not logged in: you put in your name (logged in, you play under your username).
    $('#join-name-field').hidden = false;
    $('#join-form').name.focus();
  }
}

// The host is logged in and made it a rated game: players who aren't logged in can't join.
function wantsRated(s) {
  const host = s.players[s.host === 'O' ? 'O' : 'X'];
  return Boolean(host.account) && s.ratedChoice !== false;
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
  else setting('Rated', 'Only players who are logged in can join. Log in to play it');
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
      if (me && me.username.toLowerCase() === u.username.toLowerCase()) li.classList.add('is-me');
      const rank = document.createElement('span');
      rank.className = 'leader-rank';
      rank.textContent = i + 1;
      const info = document.createElement('div');
      const name = document.createElement('div');
      name.className = 'lobby-names';
      // Tapping a player shows their profile.
      const open = document.createElement('button');
      open.type = 'button';
      open.className = 'leader-open';
      open.textContent = u.username;
      name.append(open);
      li.addEventListener('click', () => social.openProfile(u));
      const meta = document.createElement('div');
      meta.className = 'meta';
      meta.textContent = `${social.creatorPrefix(u.username)}${u.wins} W · ${u.losses} L · ${u.draws} D`;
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
    if (games.has(g.code)) { // your own game, waiting for someone
      openList.append(lobbyItem(names, `Your game · ${meta.split(' · ').slice(1).join(' · ')}`, 'Open', false, () => openGame(games.get(g.code))));
      continue;
    }
    if (g.rated && !social.signedIn()) { // rated: logged-in players only
      openList.append(lobbyItem(names, `${meta} · log in to play`, 'Log in', false, () => social.openLogin()));
      continue;
    }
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
    const yours = games.has(g.code);
    liveList.append(lobbyItem(names, yours ? `Your game · ${meta}` : meta, yours ? 'Open' : 'Watch', false, () => watchGame(g.code)));
  }
  if (!live.length) liveList.append(emptyItem('No games to watch right now.'));
}

function emptyItem(text) {
  const li = document.createElement('li');
  li.className = 'lobby-empty';
  li.textContent = text;
  return li;
}

// ---------- drop-downs: smooth open and close ----------

// How to play, and the drop-downs on the settings screen (change password and so on), all move
// the same way. The box grows and shrinks to its new height instead of snapping. The easing speeds up at
// the start and slows down at the end, so it feels like a real drawer. Clicking again while it
// moves turns it around from wherever it is.
const DROPDOWN_MS = 600;
const DROPDOWN_EASE = 'cubic-bezier(0.65, 0, 0.35, 1)'; // keep in sync with the arrow in css/style.css

function smoothDetails(details) {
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
    anim = details.animate({ height: [`${from}px`, `${to}px`] }, { duration: DROPDOWN_MS, easing: DROPDOWN_EASE });
    anim.onfinish = () => {
      anim = null;
      if (closing) details.open = false;
      details.classList.remove('closing');
      details.style.overflow = '';
    };
  });
}
document.querySelectorAll('.rules, .acct-more').forEach(smoothDetails);

// ---------- startup ----------

// Pick up every game you were playing on this device. The one that was on screen comes back on
// screen, once it's loaded (unless you've gone somewhere else meanwhile).
async function resume() {
  const saved = loadGames(); // (first: it may set the focus, moving over an older version's game)
  const focus = loadFocus();
  for (const s of saved) track(gameRecord({ code: s.code, token: s.token, role: s.role === 'O' ? 'O' : 'X' }));
  loadBotGames();
  show('home');
  const g = games.get(focus);
  if (!g) return;
  await Promise.race([g.ready, new Promise((r) => setTimeout(r, 6000))]);
  if (!cur && !wantGame && !$('#screen-home').hidden && games.get(focus) === g && g.state?.status === 'active') openGame(g);
}

// Logged out: the games you were playing as that account (and any invitation still waiting for a
// friend) leave this device's list, so the next person on it doesn't see them. They aren't left or
// lost: they carry on on the server, and logging back in brings them back (syncGames). Games
// against the computer you were playing under that username go too. A game whose state hasn't
// arrived yet is checked when it does.
function isAccountGame(g, username) {
  const p = g.state?.players?.[g.session.role];
  return Boolean(p?.account && String(p.name).toLowerCase() === username.toLowerCase());
}
function dropAccountGames(username) {
  for (const g of [...games.values()]) {
    if (g.session.watching) continue;
    if (!g.state) { g.dropFor = username; continue; }
    if (!isAccountGame(g, username)) continue;
    if (cur === g) { cur = null; saveFocus(); }
    forget(g);
  }
  // Any screen showing one of them goes back to the home screen.
  if (!cur && !$('#screen-game').hidden) show('home');
}

social.init({
  signedOut: dropAccountGames,
  show,
  back() { show(cur ? 'game' : 'home'); },
  playFriend,
  joinInvite,
  isMyGame: (code) => games.has(code),
  openReplay,
  openGame: (code) => openGameFromFriend(code),
  syncGames,
  changed() {
    updateTitle();
    updateStartForm();
    // Logged in or out on the join screen: you join under your username, or type a name.
    if (!$('#screen-join').hidden) {
      renderJoiningAs();
      if (inviteCode) showJoinInvite(inviteCode);
    }
    if (cur && cur.state) render();
    if (!$('#screen-home').hidden) renderMyGames();
  },
});
updateStartForm();

// A link like ?join=123456 opens straight to the join form.
let resumed = Promise.resolve();
const joinParam = new URLSearchParams(location.search).get('join');
if (joinParam && /^\d{6}$/.test(joinParam)) {
  for (const s of loadGames()) track(gameRecord({ code: s.code, token: s.token, role: s.role === 'O' ? 'O' : 'X' }));
  loadBotGames();
  try { localStorage.removeItem(FOCUS_KEY); } catch {}
  show('join');
  $('#join-form').code.value = joinParam;
  showJoinInvite(joinParam);
} else {
  resumed = resume();
}

// A game from a notification, a pop-up or an invitation's Continue: one of yours opens (also one
// you're playing on another device, if you're logged in); otherwise its join screen.
function openGameFromFriend(code) {
  resumed.then(async () => {
    const mine = games.get(code);
    if (mine) {
      await Promise.race([mine.ready, new Promise((r) => setTimeout(r, 6000))]);
      if (mine.state) openGame(mine);
      return;
    }
    if (social.signedIn()) {
      try {
        const { token, role, state: s } = await api.resumeGame(code);
        if (games.has(code)) openGame(games.get(code));
        else enterGame({ code, token, role }, s);
        return;
      } catch {} // not one of yours (or it's over): the join screen says what's what
    }
    cameFrom = null;
    resetJoinInvite();
    $('#join-form').reset();
    show('join');
    $('#join-form').code.value = code;
    showJoinInvite(code);
  });
}

// Every device I'm logged in on has all the games I'm playing. The server sends the list of my
// games whenever it changes (js/social.js); any this device doesn't have yet are picked up with a
// key of their own (api.resumeGame) and join the list on the home screen, without changing the
// screen. Games of mine this device has that the server doesn't list (started before the list
// existed) are reported once, the same way, so my other devices get them too.
const syncing = new Set();
const reported = new Set();
function syncGames(codes) {
  resumed.then(async () => {
    for (const code of codes) {
      if (games.has(code) || syncing.has(code)) continue;
      syncing.add(code);
      try {
        const { token, role, state: s } = await api.resumeGame(code);
        if (!games.has(code) && s.status === 'active') track(gameRecord({ code, token, role }, s));
      } catch {} finally {
        syncing.delete(code);
      }
    }
    for (const g of [...games.values()]) {
      const code = g.session.code;
      if (g.session.watching || g.session.bot || codes.includes(code) || reported.has(code)) continue;
      await Promise.race([g.ready, new Promise((r) => setTimeout(r, 6000))]);
      const me = social.user()?.username.toLowerCase();
      const p = g.state?.players?.[g.session.role];
      if (!me || g.state?.status !== 'active' || !p?.account || String(p.name).toLowerCase() !== me) continue;
      reported.add(code);
      api.resumeGame(code).catch(() => {});
    }
  });
}

// "It's your turn" notification for one of your games: that game (if it's still going).
let wantGame = null; // opened from such a notification: resume() leaves the screen to this
function openMyGame(code) {
  wantGame = code;
  resumed.then(async () => {
    const g = games.get(code);
    if (!g) { openGameFromFriend(code); return; } // playing it on another device
    await Promise.race([g.ready, new Promise((r) => setTimeout(r, 6000))]);
    if (g.state && games.get(code) === g) openGame(g);
  });
}

// The installed app: service worker (fast start, offline screen, notifications), and opening a
// friend's conversation or game from a notification.
// (After any saved game has been resumed, so that doesn't then replace the screen opened here.)
initPwa({
  openDm: (name) => resumed.then(() => social.openDmSoon(name)),
  openGame: openGameFromFriend,
  openMyGame,
  openFriends: () => resumed.then(() => social.openFriendsSoon()),
});
initInstall();
initSegmented();
initUpdateCheck(new URL(import.meta.url).searchParams.get('v')); // reload if this copy is out of date
