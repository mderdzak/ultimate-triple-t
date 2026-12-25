// Accounts, friends and messages. Accounts are optional: anyone can still play by typing a name.
//
// Signed in, the page keeps one live connection to the server (/me/live) that pushes the friends
// list (requests, who's online, unread counts), new messages, and my rating when it changes.
// The sign-in token is kept in localStorage; the password never is.
//
// Recovery emails: creating an account offers one (optional, but it's the only way back in after
// a forgotten password). If one is typed, a code emailed to it must be typed in before the account
// is made. "Forgot your username or password?" emails a code to choose a new password. The email
// can be added or changed in Settings. Accounts without one get a reminder to add one each time
// the app opens (not straight after creating the account without one).
//
// app.js calls init(hooks) with what this module needs from the game side:
//   show(name)               switch screens
//   back()                   leave a social screen: to the game if one is on, else home
//   playFriend(username)     open the start form to invite a friend
//   joinInvite(code) -> Promise   join a game a friend invited you to
//   isMyGame(code) -> bool    you're playing that game on this device
//   openGame(code)           open one of your games, or else the join screen for that game
//   openReplay(id, from) -> Promise   open a game from your history (from: where Back returns to)
//   changed()                sign-in state, rating or unread count changed (redraw names, title)
//   syncGames(codes)         the games my account is playing on any device: pick up the missing ones
import * as api from './api.js?v=32';
import { replyTools } from './replies.js?v=1';
import * as push from './push.js?v=20';
import * as banner from './banner.js?v=15';
import { avatarEl, avatarsFor, AVATAR_LABELS, DEFAULT_AVATAR } from './avatars.js?v=3';
import { passwordProblem, USERNAME_RE, MIN_PASSWORD, isReservedUsername, emailProblem, normalizeEmail, isCreator, MAX_BIO, cleanBio } from './rules.js?v=9';
import { messageTools, setServerTime } from './message-edit.js?v=3';
import { reactable, reactionsPill, openPicker } from './reactions.js?v=4';
import { receiptLabels, receiptLine } from './receipts.js?v=4';
import { needsStamp, stampLine, timeText, slideForTimes } from './timestamps.js?v=2';
import { someoneHere, lastSeen, onLook } from './attention.js?v=1';
import { sizeEmoji, sizeTyped } from './big-emoji.js?v=3';

const AUTH_KEY = 'utt-auth';
const TYPING_SHOW_MS = 6000;  // "typing…" disappears this long after the last sign of typing
const TYPING_SEND_MS = 3000;  // while you type, "I'm typing" is sent again this often
const SEARCH_VISIBLE = 5;     // players shown at once in the search list (scroll for more)

let hooks = null;
let token = null;
let me = null;           // { username, rating, games, wins, losses, draws }
let myEmail;             // my recovery email: a string, null (none yet), or undefined (not known yet)
let friendData = { friends: [], incoming: [], outgoing: [], blocked: [] };
let live = null;         // the /me/live connection
let screen = null;       // which screen is showing
let dmWith = null;       // username of the open conversation
let dmMessages = [];
let dmHasMore = false;
let dmOutbox = [];
let localId = 0;

const $ = (sel) => document.querySelector(sel);

const toFriendData = (d) => ({ friends: d.friends || [], incoming: d.incoming || [], outgoing: d.outgoing || [], blocked: d.blocked || [] });

// ---------- state other modules read ----------

export const user = () => me;
export const signedIn = () => Boolean(me && token);
export const friends = () => friendData.friends;
export const isFriend = (name) => Boolean(name) && friendData.friends.some((f) => f.username.toLowerCase() === name.trim().toLowerCase());
export const friendNamed = (name) => friendData.friends.find((f) => f.username.toLowerCase() === String(name).trim().toLowerCase()) || null;
export const unreadTotal = () => friendData.friends.reduce((n, f) => n + f.unread, 0) + friendData.incoming.length;

// ---------- sign in / out ----------

function saveAuth() {
  try {
    // The picture too, so it shows straight away next time the app opens (not the default first).
    if (token) localStorage.setItem(AUTH_KEY, JSON.stringify({ token, username: me?.username, avatar: me?.avatar }));
    else localStorage.removeItem(AUTH_KEY);
  } catch {}
}

function loadAuth() {
  try { return JSON.parse(localStorage.getItem(AUTH_KEY)); } catch { return null; }
}

function signedInAs(newToken, newUser, email) {
  token = newToken;
  me = newUser;
  myEmail = email;
  api.setAuthToken(token);
  saveAuth();
  connectLive();
  push.relink();
  renderNav();
  hooks.changed();
  if (email === null) remindEmail();
  askForNotifications();
}

function signOutLocally() {
  // This device's notifications stay switched on: the server stops sending this account's to it
  // when it logs out, and whoever logs in next on this device gets their own (push.relink).
  // Turning them off is only ever done in Settings.
  const was = me?.username || loadAuth()?.username || null;
  token = null;
  me = null;
  myEmail = undefined;
  emailReminded = false;
  if ($('#email-reminder').open) $('#email-reminder').close();
  resetEmailForms();
  friendData = { friends: [], incoming: [], outgoing: [], blocked: [] };
  api.setAuthToken(null);
  saveAuth();
  if (live) live.close();
  live = null;
  renderNav();
  // The games this account was playing leave this device's list (they carry on, and come back
  // when the account logs in again).
  if (was) hooks.signedOut?.(was);
  hooks.changed();
  if (['friends', 'dm', 'account', 'settings'].includes(screen)) hooks.back();
}

// ---------- live updates ----------

function connectLive() {
  if (live) live.close();
  live = api.connect(api.mePath(token), {
    message: onLive,
    status(s) { if (s === 'live') refreshDm(); }, // reconnected: anything missed meanwhile
    closed(code) {
      live = null;
      if (code === api.SIGNED_OUT) signOutLocally();
    },
  });
}

function onLive(msg) {
  if (msg.type === 'me' && msg.user) {
    me = msg.user;
    saveAuth();
    renderNav();
    if (screen === 'account') renderAccount();
    hooks.changed();
  } else if (msg.type === 'friends') {
    friendData = toFriendData(msg);
    if (pendingDm && friendNamed(pendingDm)) { const name = pendingDm; pendingDm = null; openDm(name); }
    renderNav();
    renderFriendOptions();
    if (screen === 'friends') { renderFriends(); refreshSearch(); }
    if (screen === 'profile') renderProfileActions();
    if (screen === 'dm') {
      if (!friendNamed(dmWith)) { showScreen('friends'); return; } // they removed you
      renderDmHead();
    }
    hooks.changed();
  } else if (msg.type === 'message' && msg.message) {
    onMessage(msg.message);
  } else if (msg.type === 'message-update' && msg.message) {
    updateMessage(msg.message); // a game invitation was accepted, turned down or finished, a reaction, edited or unsent
  } else if (msg.type === 'receipt' && typeof msg.by === 'string') {
    onReceipt(msg);
  } else if (msg.type === 'reaction' && typeof msg.from === 'string') {
    reactionToast(msg);
  } else if (msg.type === 'friend-event' && (msg.kind === 'request' || msg.kind === 'accepted')) {
    friendEventToast(msg.kind, String(msg.from));
  } else if (msg.type === 'friend-game' && /^\d{6}$/.test(String(msg.code))) {
    friendGameToast(String(msg.from), String(msg.code));
  } else if (msg.type === 'typing' && typeof msg.from === 'string') {
    setTyping(msg.from, msg.typing !== false);
  } else if (msg.type === 'history') {
    if (screen === 'account') loadHistory(); // a game just finished
  } else if (msg.type === 'games' && Array.isArray(msg.codes)) {
    hooks.syncGames(msg.codes.filter((c) => /^\d{6}$/.test(String(c))).map(String));
  } else if (msg.type === 'settings') {
    syncTheme(msg.theme);
  } else if (msg.type === 'email' && typeof msg.email === 'string') {
    myEmail = msg.email; // changed on another of my devices
    if (screen === 'settings') renderEmail();
  }
}

// Appearance, the same on all my devices: another device's choice is applied here. If the
// account has none saved yet, this device's choice becomes the account's.
function syncTheme(theme) {
  const local = window.uttTheme?.mode();
  if (!local) return;
  if (theme === 'light' || theme === 'dark' || theme === 'system') window.uttTheme.set(theme);
  else if (local !== 'system') api.setTheme(local).catch(() => {});
}
document.addEventListener('utt-theme-change', (e) => {
  // Kept for js/theme.js, which waits for it before reloading the iPad app.
  if (signedIn()) window.uttThemeSaving = api.setTheme(e.detail).catch(() => {});
});

function onMessage(m) {
  const mine = m.from.toLowerCase() === me?.username.toLowerCase();
  const other = mine ? m.to : m.from;
  if (!mine) setTyping(m.from, false); // their message arrived: they've stopped typing
  if (screen === 'dm' && dmWith && other.toLowerCase() === dmWith.toLowerCase()) {
    if (!dmMessages.some((x) => x.id === m.id)) dmMessages.push(m);
    renderDm();
    if (!mine && document.hidden) toast(m);
    else if (!mine) markDmRead();
    return;
  }
  if (!mine) toast(m);
}

// A message already shown changed (how a game invitation stands, its reactions, edited or unsent):
// redraw it if it's on screen.
function updateMessage(m) {
  // Unsent before I opened it: its in-app notification goes too.
  const from = m.from.toLowerCase();
  if (m.unsent && toastShows.get(from) === m.id) { toastShows.delete(from); banner.hide(`dm-${from}`); }
  if (screen !== 'dm') return;
  // Replies show the message they answer, which may be further back than what's loaded here.
  const quoted = dmMessages.some((x) => x.replyTo?.id === m.id);
  if (quoted) dmMessages = dmMessages.map((x) => (x.replyTo?.id === m.id ? { ...x, replyTo: { ...x.replyTo, text: m.text, unsent: Boolean(m.unsent) } } : x));
  const i = dmMessages.findIndex((x) => x.id === m.id);
  if (i < 0) { if (quoted) renderDm(); return; }
  dmMessages[i] = { ...dmMessages[i], text: m.text, invite: m.invite, reactions: m.reactions || [], edits: m.edits || [], unsent: Boolean(m.unsent) };
  renderDm();
}

// A friend has read my messages, up to the one with id upTo.
function onReceipt({ by, upTo, at }) {
  if (screen !== 'dm' || !dmWith || by.toLowerCase() !== dmWith.toLowerCase()) return;
  dmMessages = dmMessages.map((m) => {
    if (m.id > upTo || m.read || m.from.toLowerCase() === by.toLowerCase()) return m;
    return { ...m, read: true, readAt: at };
  });
  renderDm();
}

// The friend's messages somebody is really looking at in the open conversation have been read (the
// friend sees "Read"): see attention.js.
let dmReadUpTo = 0; // the last message (id) I've told the server I read, in this conversation
function markDmRead() {
  if (screen !== 'dm' || !dmWith || !someoneHere()) return;
  const name = dmWith;
  const fromThem = dmMessages.filter((m) => m.from.toLowerCase() === name.toLowerCase());
  const seen = dmReplies.lastRead(lastSeen(dmReplies.log()), fromThem, dmReadUpTo);
  const theirs = fromThem.filter((m) => m.id <= seen);
  const last = theirs.length ? theirs[theirs.length - 1].id : 0;
  if (last <= dmReadUpTo) return;
  const before = dmReadUpTo;
  dmReadUpTo = last;
  api.markRead(name, last).catch(() => { if (dmWith === name && dmReadUpTo === last) dmReadUpTo = before; });
}
onLook(markDmRead);
slideForTimes($('#dm-log'));

// Get the latest messages of the open conversation again: whatever arrived, changed or was read
// while the app was in the background or the connection was down. Then they've been read.
async function refreshDm() {
  const name = dmWith;
  if (screen !== 'dm' || !name || !dmMessages.length) return; // (still opening: openDm gets them)
  try {
    const { messages, hasMore } = await api.getMessages(name);
    if (dmWith !== name || !messages.length) return;
    const first = messages[0].id;
    const last = messages[messages.length - 1].id;
    // Keep the earlier pages, unless so much arrived that there'd be a gap after them.
    const joinsUp = !hasMore || dmMessages.some((m) => m.id >= first);
    const older = joinsUp ? dmMessages.filter((m) => m.id < first) : [];
    if (!older.length) dmHasMore = hasMore;
    dmMessages = [...older, ...messages, ...dmMessages.filter((m) => m.id > last)];
    renderDm();
    markDmRead();
  } catch {}
}

// Change some fields of a message in the conversation with `name`, if it's still on screen.
function patchDm(name, id, fields) {
  const i = dmMessages.findIndex((x) => x.id === id);
  if (dmWith !== name || i < 0) return;
  dmMessages[i] = { ...dmMessages[i], ...fields };
  renderDm();
}

// React to a message in the conversation on screen (emoji '' takes mine off). It shows at once,
// and goes back if the server says no.
async function reactToDm(m, emoji) {
  const name = dmWith;
  const myName = me ? me.username : '';
  const before = m.reactions || [];
  const others = before.filter((r) => r.from.toLowerCase() !== myName.toLowerCase());
  patchDm(name, m.id, { reactions: emoji ? [...others, { from: myName, emoji }] : others });
  $('#dm-error').textContent = '';
  try {
    const { message } = await api.reactToMessage(name, m.id, emoji);
    if (dmWith === name) updateMessage(message);
  } catch (err) {
    if (dmWith !== name) return;
    patchDm(name, m.id, { reactions: before });
    $('#dm-error').textContent = err.message;
  }
}

// Back to the tab: catch up on messages read meanwhile, and reconnect at once.
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  if (live) live.reconnectNow();
  refreshDm();
});

// ---------- "typing…" ----------

// Friends typing a message to me right now (lower-case name -> timer that clears it), shown in
// the conversation and in the friends list.
const typingFrom = new Map();
const isTyping = (name) => typingFrom.has(String(name).toLowerCase());

function setTyping(from, typing) {
  const key = from.toLowerCase();
  clearTimeout(typingFrom.get(key));
  if (typing) typingFrom.set(key, setTimeout(() => setTyping(from, false), TYPING_SHOW_MS));
  else if (!typingFrom.delete(key)) return; // wasn't shown anyway
  if (screen === 'friends') renderFriends();
  if (screen === 'dm') renderDmTyping();
}

function renderDmTyping() {
  const el = $('#dm-typing');
  el.replaceChildren();
  if (!dmWith || !isTyping(dmWith)) return;
  const dots = document.createElement('span');
  dots.className = 'typing-dots';
  dots.setAttribute('aria-hidden', 'true');
  dots.append(document.createElement('i'), document.createElement('i'), document.createElement('i'));
  el.append(dots, `${dmWith} is typing`);
}

// Tell the friend I'm writing to that I'm typing (again every few seconds while I am), or that I
// stopped (cleared the box, or left the conversation).
let typingTo = null;
let typingSentAt = 0;
function sendTyping(on) {
  if (!live) return;
  if (on && dmWith) {
    if (typingTo === dmWith && Date.now() - typingSentAt < TYPING_SEND_MS) return;
    if (typingTo && typingTo !== dmWith) live.notify({ type: 'typing', to: typingTo, typing: false });
    typingTo = dmWith;
    typingSentAt = Date.now();
    live.notify({ type: 'typing', to: dmWith, typing: true });
  } else if (!on && typingTo) {
    live.notify({ type: 'typing', to: typingTo, typing: false });
    typingTo = null;
    typingSentAt = 0;
  }
}

// ---------- toasts: a new message while you're elsewhere ----------

// The message each friend's in-app notification shows (lower-case name -> message id).
const toastShows = new Map();

// A message (or game invitation) from a friend while you're in the app: an in-app notification
// at the top (js/banner.js), saying what the phone notification would.
function toast(m) {
  const friend = friendNamed(m.from);
  toastShows.set(m.from.toLowerCase(), m.id);
  banner.show({
    key: `dm-${m.from.toLowerCase()}`,
    title: m.from,
    body: m.code ? inviteToastText(m) : m.text,
    user: friend || { username: m.from },
    onOpen: () => openDm(m.from),
    action: m.code ? { label: 'Accept', onClick: () => hooks.joinInvite(m.code).catch((err) => openDm(m.from, inviteError(err))) } : null,
  });
}

// A friend reacted to one of my messages while I'm in the app but not in that conversation.
function reactionToast(r) {
  if (screen === 'dm' && dmWith && dmWith.toLowerCase() === r.from.toLowerCase() && !document.hidden) return;
  const friend = friendNamed(r.from);
  toastShows.delete(r.from.toLowerCase());
  banner.show({
    key: `dm-${r.from.toLowerCase()}`,
    title: r.from,
    body: String(r.body || ''),
    user: friend || { username: r.from },
    onOpen: () => openDm(r.from),
  });
}

// "Invited you to a game: You play X (move first) · Rated · Private (no spectators)"
function inviteToastText(m) {
  const settings = m.invite && m.invite.settings;
  return settings ? `Invited you to a game: ${inviteSettingsText(settings, false).join(' · ')}` : 'Invited you to a game';
}

// A friend request, or a request of yours accepted, while you're in the app.
function friendEventToast(kind, from) {
  const friend = friendNamed(from);
  banner.show(kind === 'request'
    ? {
      key: `friend-${from.toLowerCase()}`,
      title: `${from} wants to be friends`,
      body: 'Tap to accept or decline.',
      user: { username: from },
      onOpen: openFriendsSoon,
      action: { label: 'View', onClick: openFriendsSoon },
    }
    : {
      key: `friend-${from.toLowerCase()}`,
      title: `${from} accepted your friend request`,
      body: 'You can message them and invite them to games now.',
      user: friend || { username: from },
      onOpen: () => openDm(from),
      action: { label: 'Message', onClick: () => openDm(from) },
    });
}

// The Friends screen (from a friend-request notification or pop-up).
export function openFriendsSoon() {
  if (!signedIn() && !token) return;
  showScreen('friends');
  refreshFriends().then(() => { if (screen === 'friends') renderFriends(); });
}

// A friend started a game in the lobby while you're in the app.
function friendGameToast(from, code) {
  banner.show({
    key: `lobby-${from.toLowerCase()}`,
    title: `${from} wants to play`,
    body: "They're waiting in the lobby for an opponent. Tap to play them.",
    user: friendNamed(from) || { username: from },
    onOpen: () => hooks.openGame(code),
    action: { label: 'Play', onClick: () => hooks.openGame(code) },
  });
}

function inviteError(err) {
  return err.status === 404 ? 'That game has ended.' : err.message;
}

// ---------- screens ----------

// Called by app.js whenever the screen changes.
export function onShow(name) {
  if (name !== 'dm') sendTyping(false);
  screen = name;
  if (name !== 'dm') { dmWith = null; dmMessages = []; dmOutbox = []; dmTools.reset(); dmReplies.reset(); }
  if (name !== 'friends') { hideSearch(); $('#friend-search-input').value = ''; }
  if (name !== 'account') $('#bio-form').hidden = true;
  document.querySelectorAll('.account-bar .btn').forEach((b) => b.classList.remove('current'));
  if (name === 'friends' || name === 'dm') $('#go-friends').classList.add('current');
  if (name === 'account' || name === 'replay') $('#go-account').classList.add('current');
  if (name === 'settings') $('#go-settings').classList.add('current');
  if (name === 'login' || name === 'forgot') $('#go-login').classList.add('current');
  if (name === 'account' && signedIn()) { renderAccount(); loadHistory(); }
  if (name === 'settings' && signedIn()) { renderEmail(); renderNotifications(); }
}

function showScreen(name) {
  hooks.show(name);
  if (name === 'friends') renderFriends();
  if (name === 'account') renderAccount();
  if (name === 'profile') renderProfile();
}

function renderNav() {
  const inn = signedIn();
  $('#go-login').hidden = inn;
  $('#go-friends').hidden = !inn;
  $('#go-account').hidden = !inn;
  $('#go-settings').hidden = !inn;
  if (!inn) return;
  $('#nav-name').textContent = me.username;
  $('#nav-rating').textContent = me.rating;
  $('#nav-avatar').replaceChildren(avatarEl(me, '22px'));
  const n = unreadTotal();
  $('#friends-badge').hidden = !n;
  $('#friends-badge').textContent = n > 99 ? '99+' : n;
  $('#go-friends').setAttribute('aria-label', n ? `Friends, ${n} new` : 'Friends');
  $('#go-account').setAttribute('aria-label', `Your account: ${me.username}, rating ${me.rating}`);
}

// The start form's "Send an invitation to": nobody (you send the code), or one of your friends.
// One card per friend, under "Nobody: I'll send the code myself" (radio buttons, styled as cards).
function renderFriendOptions() {
  const list = $('#invite-list');
  const chosen = list.querySelector('input:checked')?.value || '';
  list.replaceChildren(list.firstElementChild);
  for (const f of friendData.friends) {
    const label = document.createElement('label');
    label.className = 'invite-option';
    const input = document.createElement('input');
    input.type = 'radio';
    input.name = 'invite';
    input.value = f.username;
    const card = document.createElement('span');
    card.className = 'invite-card';
    const pic = avatarEl(f, '32px');
    if (f.online) pic.classList.add('is-online');
    const text = document.createElement('span');
    text.className = 'invite-text';
    const name = document.createElement('span');
    name.className = 'invite-name';
    name.textContent = f.username;
    const sub = document.createElement('small');
    sub.textContent = f.online ? 'Online now' : 'Gets the invitation in their messages';
    text.append(name, sub);
    card.append(pic, text);
    label.append(input, card);
    list.append(label);
  }
  setInvite(friendNamed(chosen) ? friendNamed(chosen).username : '');
}

// The friend picked to invite ('' for nobody), and picking one.
export const invitePick = () => $('#invite-list input:checked')?.value || '';
export function setInvite(username) {
  for (const r of document.querySelectorAll('#invite-list input')) r.checked = r.value === username;
}

// ---------- log in / create account ----------

function loginMode() {
  return $('#login-form').mode.value;
}

// Creating an account: say what's wrong with the password as it's typed, using the same rules as
// the server (js/rules.js).
function updatePasswordFeedback() {
  const form = $('#login-form');
  const el = $('#password-feedback');
  if (loginMode() !== 'register' || !form.password.value) { el.hidden = true; return; }
  const problem = passwordProblem(form.password.value, form.username.value.trim());
  el.hidden = false;
  el.textContent = problem || 'Good password.';
  el.classList.toggle('ok', !problem);
}

function updateLoginForm() {
  const form = $('#login-form');
  const register = loginMode() === 'register';
  $('#signup-avatar-field').hidden = !register;
  $('#signup-bio-field').hidden = !register;
  updateSignupBioCount();
  if (register) renderSignupPicker();
  $('#login-title').textContent = register ? 'Create an account' : 'Log in';
  $('#login-submit').textContent = register ? 'Create account' : 'Log in';
  $('#confirm-field').hidden = !register;
  $('#show-passwords-field').hidden = !register;
  if (!register && form.show.checked) { form.show.checked = false; form.show.dispatchEvent(new Event('change')); }
  $('#email-field').hidden = !register;
  $('#email-why').hidden = !register;
  $('#forgot-row').hidden = register;
  form.password.autocomplete = register ? 'new-password' : 'current-password';
  updatePasswordFeedback();
  $('#login-hint').textContent = register
    ? `Pick a username (3 to 20 letters, numbers or _) and a password of at least ${MIN_PASSWORD} characters that isn't a common one. If you add a recovery email, we'll email you a code to check it.`
    : 'Log in to keep a rating, add friends and message them. You can still play without an account.';
}

export function openLogin(mode = 'login') {
  const form = $('#login-form');
  form.reset();
  signupAvatar = DEFAULT_AVATAR;
  form.mode.value = mode;
  $('#login-error').textContent = '';
  showSignupCode(false);
  updateLoginForm();
  showScreen('login');
  form.username.focus();
}

// Creating an account, step 2: the code emailed to the recovery email. The details typed in step 1
// are kept (in memory only) until the account is made or you go back.
let pendingSignup = null;

function showSignupCode(on) {
  if (!on) pendingSignup = null;
  $('#login-form').hidden = on;
  $('#signup-code-form').hidden = !on;
  $('#signup-code-error').textContent = '';
  $('#signup-code-form').reset();
  if (on) {
    $('#signup-code-text').textContent = `We sent a 6-digit code to ${pendingSignup.email}. Type it in to finish creating your account. It works for 15 minutes.`;
    $('#signup-code-form').code.focus();
  }
}

function updateSignupBioCount() {
  $('#signup-bio-count').textContent = `${$('#login-form').bio.value.length}/${MAX_BIO}`;
}

async function submitSignupCode(e) {
  e.preventDefault();
  const form = e.currentTarget;
  const error = $('#signup-code-error');
  const code = form.code.value.replace(/\s/g, '');
  error.textContent = '';
  if (!/^\d{6}$/.test(code)) { error.textContent = 'Enter the 6-digit code from the email.'; return; }
  const { username, password, email, avatar, bio } = pendingSignup;
  const button = $('#signup-code-submit');
  button.disabled = true;
  try {
    const { token: t, user: u, email: saved } = await api.register(username, password, email, code, avatar);
    showSignupCode(false);
    await finishSignup(t, u, saved, bio);
  } catch (err) {
    error.textContent = err.message;
  } finally {
    button.disabled = false;
  }
}

// The account is made: sign in, and save the bio typed when signing up. If saving the bio fails,
// the account is still made, and the bio can be added on the account page.
async function finishSignup(t, u, email, bio) {
  window.uttAnalytics?.event('sign_up', { method: 'password' });
  $('#login-form').reset();
  // They've just chosen not to add a recovery email, so no reminder pop-up this time.
  if (email === null) emailReminded = true;
  signedInAs(t, u, email);
  if (bio) {
    try { me = (await api.setBio(bio)).user || me; } catch { /* add it later on the account page */ }
  }
  hooks.back();
}

async function resendSignupCode() {
  if (!pendingSignup) return;
  const { username, password, email } = pendingSignup;
  $('#signup-code-error').textContent = '';
  try {
    await api.signupCode(username, password, email);
    $('#signup-code-text').textContent = `We sent a new code to ${email}. Only the newest code works. It works for 15 minutes.`;
  } catch (err) {
    $('#signup-code-error').textContent = err.message;
  }
}

async function submitLogin(e) {
  e.preventDefault();
  const form = e.currentTarget;
  const register = loginMode() === 'register';
  const username = form.username.value.trim();
  const password = form.password.value;
  const error = $('#login-error');
  error.textContent = '';
  if (!username || !password) { error.textContent = 'Enter a username and password.'; return; }
  if (register) {
    if (!USERNAME_RE.test(username)) { error.textContent = 'Usernames are 3 to 20 letters, numbers or _.'; return; }
    if (isReservedUsername(username)) { error.textContent = 'That username is reserved. Pick another one.'; return; }
    const problem = passwordProblem(password, username);
    if (problem) { error.textContent = `${problem}.`.replace(/\.\.$/, '.'); return; }
    const mismatch = passwordsMismatch(form);
    if (mismatch) { error.textContent = mismatch; updatePasswordFeedback(); return; }
    // The recovery email is optional, but if something is typed it has to look like an email.
    const emailBad = normalizeEmail(form.email.value) ? emailProblem(form.email.value) : null;
    if (emailBad) { error.textContent = `${emailBad}.`; return; }
    if (cleanBio(form.bio.value).length > MAX_BIO) { error.textContent = `Bios are at most ${MAX_BIO} characters.`; return; }
  }
  const button = $('#login-submit');
  button.disabled = true;
  try {
    if (register) {
      const email = normalizeEmail(form.email.value);
      const bio = cleanBio(form.bio.value);
      if (!email) {
        // No recovery email: no code to type, the account is made straight away.
        const { token: t, user: u } = await api.register(username, password, '', '', signupAvatar);
        await finishSignup(t, u, null, bio);
        return;
      }
      await api.signupCode(username, password, email);
      pendingSignup = { username, password, email, avatar: signupAvatar, bio };
      showSignupCode(true);
      return;
    }
    const { token: t, user: u, email } = await api.login(username, password);
    window.uttAnalytics?.event('login', { method: 'password' });
    form.reset();
    signedInAs(t, u, email);
    hooks.back();
  } catch (err) {
    error.textContent = err.message;
  } finally {
    button.disabled = false;
  }
}

// ---------- typing a new password twice ----------

// The "Show passwords" box shows both passwords as plain text, so you can see what's really in
// each box (the dots hide it). Clearing the form hides them again.
function setUpShowPasswords(form) {
  const show = (on) => {
    form.password.type = on ? 'text' : 'password';
    form.confirm.type = on ? 'text' : 'password';
  };
  form.show.addEventListener('change', () => show(form.show.checked));
  form.addEventListener('reset', () => show(false));
}

// If the two boxes don't hold the same password, says so, empties both boxes and puts you back
// in the first one. Emptying them matters: a phone can fill a box by itself (for example
// iPhone's "Strong Password"), and behind the dots that looks just like what you typed, so
// typing again into the same boxes would keep failing.
function passwordsMismatch(form) {
  const first = form.password.value;
  const second = form.confirm.value;
  // The same letters in a different hidden form (some keyboards type accents that way) count as the same.
  if (first.normalize('NFC') === second.normalize('NFC')) return '';
  const message = first.trim() === second.trim()
    ? "The passwords don't match: one of them has a space at the start or end. Type the password in both boxes again."
    : "The passwords don't match. Type the password in both boxes again. Tick \"Show passwords\" to see what you're typing.";
  form.password.value = '';
  form.confirm.value = '';
  form.password.focus();
  return message;
}

// ---------- forgot your username or password ----------

let resetLogin = '';     // the username or email the code was sent for

function openForgot() {
  const typed = $('#login-form').username.value.trim();
  $('#forgot-form').reset();
  $('#forgot-form').login.value = typed;
  $('#forgot-error').textContent = '';
  showResetStep(false);
  showScreen('forgot');
  $('#forgot-form').login.focus();
}

function showResetStep(on) {
  $('#forgot-form').hidden = on;
  $('#reset-form').hidden = !on;
  $('#reset-form').reset();
  $('#reset-error').textContent = '';
  $('#reset-feedback').hidden = true;
  if (on) {
    $('#reset-text').textContent = "If that account has a recovery email, we've sent it a 6-digit code and your username. Type the code in and choose a new password. The code works for 15 minutes.";
    $('#reset-form').code.focus();
  }
}

async function submitForgot(e) {
  e.preventDefault();
  const login = e.currentTarget.login.value.trim();
  const error = $('#forgot-error');
  error.textContent = '';
  if (!login) { error.textContent = 'Enter your username or email.'; return; }
  const button = $('#forgot-submit');
  button.disabled = true;
  try {
    await api.resetCode(login);
    resetLogin = login;
    showResetStep(true);
  } catch (err) {
    error.textContent = err.message;
  } finally {
    button.disabled = false;
  }
}

// The new password is checked as it's typed, with the username if that's what was entered.
const resetUsername = () => (resetLogin.includes('@') ? '' : resetLogin);

function updateResetFeedback() {
  const form = $('#reset-form');
  const el = $('#reset-feedback');
  if (!form.password.value) { el.hidden = true; return; }
  const problem = passwordProblem(form.password.value, resetUsername());
  el.hidden = false;
  el.textContent = problem || 'Good password.';
  el.classList.toggle('ok', !problem);
}

async function submitReset(e) {
  e.preventDefault();
  const form = e.currentTarget;
  const error = $('#reset-error');
  const code = form.code.value.replace(/\s/g, '');
  error.textContent = '';
  if (!/^\d{6}$/.test(code)) { error.textContent = 'Enter the 6-digit code from the email.'; return; }
  const problem = passwordProblem(form.password.value, resetUsername());
  if (problem) { error.textContent = `${problem}.`.replace(/\.\.$/, '.'); return; }
  const mismatch = passwordsMismatch(form);
  if (mismatch) { error.textContent = mismatch; updateResetFeedback(); return; }
  const button = $('#reset-submit');
  button.disabled = true;
  try {
    const { token: t, user: u, email } = await api.resetPassword(resetLogin, code, form.password.value);
    form.reset();
    signedInAs(t, u, email);
    hooks.back();
    alert(`Password changed. You're logged in as ${u.username}.`);
  } catch (err) {
    error.textContent = err.message;
  } finally {
    button.disabled = false;
  }
}

async function resendReset() {
  $('#reset-error').textContent = '';
  try {
    await api.resetCode(resetLogin);
    $('#reset-text').textContent = 'If that account has a recovery email, a new code is on its way. Only the newest code works.';
  } catch (err) {
    $('#reset-error').textContent = err.message;
  }
}

// ---------- recovery email (Settings) ----------

let pendingEmail = '';

function renderEmail() {
  $('#email-current').textContent = myEmail
    ? `Your recovery email is ${myEmail}. To change it, enter a new one and your password. We'll email a code to the new address.`
    : myEmail === null
      ? "You don't have a recovery email yet. Add one so a forgotten password can be reset."
      : '';
  $('#email-form').querySelector('label').firstChild.textContent = myEmail ? 'New recovery email ' : 'Recovery email ';
}

function resetEmailForms() {
  pendingEmail = '';
  $('#email-form').reset();
  $('#email-code-form').reset();
  $('#email-form').hidden = false;
  $('#email-code-form').hidden = true;
  $('#email-error').textContent = '';
  $('#email-code-error').textContent = '';
}

async function submitEmail(e) {
  e.preventDefault();
  const form = e.currentTarget;
  const error = $('#email-error');
  error.textContent = '';
  const problem = emailProblem(form.email.value);
  if (problem) { error.textContent = `${problem}.`; return; }
  if (!form.password.value) { error.textContent = 'Enter your password.'; return; }
  const email = normalizeEmail(form.email.value);
  const button = $('#email-submit');
  button.disabled = true;
  try {
    await api.emailCode(form.password.value, email);
    form.reset();
    pendingEmail = email;
    form.hidden = true;
    $('#email-code-form').hidden = false;
    $('#email-code-text').textContent = `We sent a 6-digit code to ${email}. Type it in to make it your recovery email. It works for 15 minutes.`;
    $('#email-code-form').code.focus();
  } catch (err) {
    error.textContent = err.message;
  } finally {
    button.disabled = false;
  }
}

async function submitEmailCode(e) {
  e.preventDefault();
  const form = e.currentTarget;
  const error = $('#email-code-error');
  const code = form.code.value.replace(/\s/g, '');
  error.textContent = '';
  if (!/^\d{6}$/.test(code)) { error.textContent = 'Enter the 6-digit code from the email.'; return; }
  const button = $('#email-code-submit');
  button.disabled = true;
  try {
    const { email } = await api.confirmEmail(code);
    myEmail = email;
    resetEmailForms();
    renderEmail();
    $('#email-details').open = false;
    alert(`Recovery email saved: ${email}.`);
  } catch (err) {
    error.textContent = err.message;
  } finally {
    button.disabled = false;
  }
}

// Accounts without a recovery email: a pop-up once each time the app opens (after any other
// pop-up has been closed).
let emailReminded = false;

function remindEmail() {
  if (emailReminded) return;
  emailReminded = true;
  const tryShow = () => {
    if (!signedIn() || myEmail !== null) return;
    const other = document.querySelector('dialog[open]');
    if (other) { other.addEventListener('close', () => setTimeout(tryShow, 400), { once: true }); return; }
    const d = $('#email-reminder');
    if (typeof d.showModal === 'function') d.showModal();
    else d.setAttribute('open', '');
  };
  setTimeout(tryShow, 1500);
}

function addEmailNow() {
  $('#email-reminder').close();
  openSettings();
  resetEmailForms();
  $('#email-details').open = true;
  $('#email-details').scrollIntoView({ block: 'center' });
  $('#email-form').email.focus();
}

// ---------- asking to turn notifications on (the installed app) ----------

// The first time someone opens the installed app (from their Home Screen, Dock or app list), a
// pop-up encourages them to turn notifications on. Once per device: "Not now" or "Turn on" and it
// never comes back (Settings still has the switch). Notifications need an account, so if they
// aren't logged in it offers "Log in" instead, and asks again (with "Turn on") right after they
// log in or create an account. Not shown if notifications are already on or blocked, or the
// device can't show them.
const NOTIFY_ASK_KEY = 'utt-notify-asked'; // unset: not asked yet; 'login': ask after logging in; 'done'
const notifyAskState = () => { try { return localStorage.getItem(NOTIFY_ASK_KEY); } catch { return 'done'; } };
const setNotifyAskState = (v) => { try { localStorage.setItem(NOTIFY_ASK_KEY, v); } catch {} };
let notifyAskQueued = false;

function askForNotifications() {
  if (notifyAskQueued || !push.isInstalledApp() || !push.supported()) return;
  if (notifyAskState() === 'done' || (notifyAskState() === 'login' && !signedIn())) return;
  notifyAskQueued = true;
  const tryShow = async () => {
    // After any other pop-up (a recovery-email reminder, say) has been closed.
    const other = document.querySelector('dialog[open]');
    if (other) { other.addEventListener('close', () => setTimeout(tryShow, 400), { once: true }); return; }
    notifyAskQueued = false;
    if (push.permission() === 'denied' || await push.isOn()) { setNotifyAskState('done'); return; }
    if (notifyAskState() === 'done' || (notifyAskState() === 'login' && !signedIn())) return;
    const inn = signedIn();
    const what = "Find out straight away when a friend messages you, invites you to a game or sends a friend request, and when it's your turn, even when the app is closed.";
    $('#notify-ask-text').textContent = inn
      ? `${what} You can turn them off any time in Settings.`
      : `${what} Notifications need an account: log in or create one (it's free), and we'll ask again.`;
    $('#notify-ask-yes').textContent = inn ? 'Turn on' : 'Log in';
    $('#notify-ask-error').textContent = '';
    const d = $('#notify-ask');
    if (typeof d.showModal === 'function') d.showModal();
    else d.setAttribute('open', '');
  };
  setTimeout(tryShow, 2500);
}

async function answerNotifyAsk() {
  const d = $('#notify-ask');
  if (!signedIn()) {
    setNotifyAskState('login');
    d.close();
    openLogin();
    return;
  }
  const yes = $('#notify-ask-yes');
  yes.disabled = true;
  setNotifyAskState('done');
  try {
    await push.turnOn(); // asks the phone for permission: must run straight from the tap
    d.close();
    if (screen === 'settings') renderNotifications();
  } catch (err) {
    $('#notify-ask-error').textContent = err instanceof DOMException || !err?.message
      ? "Couldn't turn on notifications on this device. You can try again in Settings."
      : err.message;
    yes.hidden = true;
    $('#notify-ask-later').textContent = 'OK';
  } finally {
    yes.disabled = false;
  }
}

// ---------- the site's creator ----------

// A small, quiet "site creator" label shown under the creator's name (search, games).
export function creatorTag() {
  const s = document.createElement('span');
  s.className = 'creator-tag';
  s.textContent = 'site creator';
  return s;
}

// The creator's name with the "site creator" label on a second line underneath it.
export function nameWithCreatorTag(...nameParts) {
  const box = document.createElement('span');
  box.className = 'name-stack';
  const name = document.createElement('span');
  name.className = 'name-stack-name';
  name.append(...nameParts);
  box.append(name, creatorTag());
  return box;
}

// "site creator · " at the start of a line under the creator's name, else nothing.
export const creatorPrefix = (name) => (isCreator(name) ? 'site creator · ' : '');

// ---------- friends ----------

function friendsItem({ user: u, name, online, meta, buttons, onOpen, typing = false }) {
  const li = document.createElement('li');
  li.className = 'lobby-item friend-item';
  const pic = avatarEl(u, '36px');
  if (online) pic.classList.add('is-online');
  if (onOpen) { pic.classList.add('pic-open'); pic.addEventListener('click', onOpen); }
  li.append(pic);
  const info = document.createElement('div');
  info.className = 'friend-info';
  const names = document.createElement(onOpen ? 'button' : 'div');
  names.className = 'lobby-names';
  if (onOpen) { names.type = 'button'; names.classList.add('friend-open'); names.addEventListener('click', onOpen); }
  if (online !== undefined) {
    const dot = document.createElement('span');
    dot.className = `presence${online ? ' online' : ''}`;
    dot.title = online ? 'Online' : 'Offline';
    names.append(dot);
  }
  names.append(name);
  const m = document.createElement('div');
  m.className = `meta${typing ? ' is-typing' : ''}`;
  m.textContent = meta;
  info.append(names, m);
  const row = document.createElement('div');
  row.className = 'item-buttons';
  for (const b of buttons) row.append(b);
  li.append(info, row);
  return li;
}

function button(text, primary, onClick, badge = 0) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = `btn btn-small${primary ? ' btn-primary' : ''}`;
  b.textContent = text;
  if (badge) {
    const s = document.createElement('span');
    s.className = 'badge';
    s.textContent = badge > 99 ? '99+' : badge;
    b.append(s);
  }
  b.addEventListener('click', async () => {
    b.disabled = true;
    try { await onClick(); } finally { b.disabled = false; }
  });
  return b;
}

const record = (u) => (u.games ? `${u.wins} W · ${u.losses} L · ${u.draws} D` : 'No rated games yet');

function renderFriends() {
  if (!signedIn()) return;
  const { friends: list, incoming, outgoing } = friendData;
  const reqs = $('#friend-requests');
  reqs.textContent = '';
  for (const u of incoming) {
    reqs.append(friendsItem({
      user: u,
      name: u.username,
      meta: `${creatorPrefix(u.username)}${u.rating} · wants to be friends`,
      onOpen: () => openProfile(u),
      buttons: [
        button('Decline', false, () => friendAction(() => api.removeFriend(u.username))),
        button('Accept', true, () => friendAction(() => api.addFriend(u.username))),
      ],
    }));
  }
  for (const u of outgoing) {
    reqs.append(friendsItem({
      user: u,
      name: u.username,
      meta: `${creatorPrefix(u.username)}Waiting for them to accept`,
      onOpen: () => openProfile(u),
      buttons: [button('Cancel', false, () => friendAction(() => api.removeFriend(u.username)))],
    }));
  }
  $('#requests-block').hidden = !incoming.length && !outgoing.length;

  const ul = $('#friend-list');
  ul.textContent = '';
  for (const f of list) {
    ul.append(friendsItem({
      user: f,
      name: f.username,
      online: f.online,
      meta: creatorPrefix(f.username) + (isTyping(f.username) ? `${f.rating} · typing…` : `${f.rating} · ${f.online ? 'online' : 'offline'}`),
      typing: isTyping(f.username),
      onOpen: () => openProfile(f),
      buttons: [
        button('Play', false, () => hooks.playFriend(f.username)),
        button('Message', true, () => openDm(f.username), f.unread),
      ],
    }));
  }
  if (!list.length) {
    const li = document.createElement('li');
    li.className = 'lobby-empty';
    li.textContent = 'No friends yet. Search for someone above: matching players show up as you type. They need an account too.';
    ul.append(li);
  }
  const blockedList = $('#blocked-list');
  blockedList.replaceChildren();
  for (const u of friendData.blocked) {
    blockedList.append(friendsItem({
      user: u,
      name: u.username,
      meta: `${creatorPrefix(u.username)}Blocked`,
      onOpen: () => openProfile(u),
      buttons: [button('Unblock', false, () => friendAction(() => api.unblockUser(u.username)))],
    }));
  }
  $('#blocked-block').hidden = !friendData.blocked.length;
  $('#friends-meta').textContent = live ? '' : 'Connecting…';
}

async function friendAction(fn) {
  $('#friends-error').textContent = '';
  try {
    const data = await fn();
    friendData = toFriendData(data);
    renderFriends();
    refreshSearch();
    if (screen === 'profile') renderProfileActions();
    renderNav();
    renderFriendOptions();
    hooks.changed();
  } catch (err) {
    $('#friends-error').textContent = err.message;
    if (screen === 'profile') $('#profile-error').textContent = err.message;
  }
}

// ---------- finding players to add ----------

// The search box on the Friends screen opens a list of players you can add, right under it, when
// you tap it: everyone with nothing typed (A to Z, 50 at first and more as you scroll), and as you
// type, players whose username starts with what you've typed ("j": john and josh; "joh": only
// john). Your friends and anyone in a request with you (either way) aren't in it. Tap a player
// for their profile, or their Add button to send a request. Tapping anywhere else closes it.
const SEARCH_DELAY_MS = 120;
let searchTimer = null;
let searchSeq = 0;
let searchResults = [];
let searchActive = -1;  // the highlighted result (arrow keys), or -1
let searchQuery = '';   // '' while showing every player
let browseMore = false; // every player: there are more to load
let browseLoading = false;

function onSearchInput() {
  const q = $('#friend-search-input').value.trim();
  $('#friends-error').textContent = '';
  clearTimeout(searchTimer);
  if (!q) { showAllPlayers(); return; }
  if (!/^[A-Za-z0-9_]{1,20}$/.test(q)) {
    searchQuery = q;
    searchResults = [];
    renderSearch('Usernames only have letters, numbers and _.');
    return;
  }
  searchTimer = setTimeout(() => runSearch(q), SEARCH_DELAY_MS);
}

async function runSearch(q) {
  const seq = ++searchSeq;
  try {
    const { users } = await api.searchUsers(q);
    if (seq !== searchSeq || !searchOpen()) return; // a newer search is on its way, or the box was left
    searchQuery = q;
    searchResults = users;
    searchActive = users.length ? 0 : -1;
    renderSearch();
  } catch (err) {
    if (seq !== searchSeq) return;
    if (err.status === 401) { signOutLocally(); return; }
    searchResults = [];
    renderSearch(err.message);
  }
}

// Every player but me, A to Z. more: add the next page to the list already showing.
async function showAllPlayers(more = false) {
  if (!signedIn()) return;
  if (more && (browseLoading || !browseMore || searchQuery)) return;
  const seq = ++searchSeq;
  browseLoading = true;
  try {
    const after = more && searchResults.length ? searchResults[searchResults.length - 1].username : '';
    const { users, more: hasMore } = await api.searchUsers('', after);
    if (seq !== searchSeq || !searchOpen()) return; // something newer is on its way, or the box was left
    searchQuery = '';
    searchResults = more ? searchResults.concat(users) : users;
    if (!more) searchActive = -1;
    browseMore = Boolean(hasMore);
    renderSearch('', !more);
  } catch (err) {
    if (seq !== searchSeq) return;
    if (err.status === 401) { signOutLocally(); return; }
    if (!more) { searchResults = []; renderSearch(err.message, true); }
    return;
  } finally {
    browseLoading = false;
  }
  onResultsScroll(); // the list doesn't fill its box yet: load the next page straight away
}

// Near the bottom of the list of every player: load the next page.
function onResultsScroll() {
  const list = $('#friend-search-results');
  if (list.scrollTop + list.clientHeight > list.scrollHeight - 120) showAllPlayers(true);
}

// Redraw the list (whether each player is a friend, requested...) after the friends list changed.
function refreshSearch() {
  if (screen === 'friends' && !$('#friend-search-results').hidden) renderSearch();
}

// How I'm related to a player in the list, from my friends list (kept up to date live), so
// accepting, adding or removing someone shows straight away.
function relationOf(u) {
  const named = (list) => list.some((f) => f.username.toLowerCase() === u.username.toLowerCase());
  if (named(friendData.blocked)) return 'blocked';
  if (named(friendData.friends)) return 'friend';
  if (named(friendData.outgoing)) return 'requested';
  if (named(friendData.incoming)) return 'incoming';
  return null;
}

// The list only shows while you're in the search box.
const searchOpen = () => document.activeElement === $('#friend-search-input');

// Players you're now friends with or in a request with (added from this list, say) drop out of it.
const linked = (u) => ['friend', 'requested', 'incoming'].includes(relationOf(u));

function hideSearch() {
  searchSeq++;
  searchResults = [];
  searchActive = -1;
  $('#friend-search-results').hidden = true;
  $('#friend-search-results').textContent = '';
  $('#friend-search-input').setAttribute('aria-expanded', 'false');
  $('#friend-search-input').removeAttribute('aria-activedescendant');
}

const RELATION_TEXT = { friend: 'Friends', requested: 'Requested', incoming: 'Accept', blocked: 'Blocked' };

// toTop: start at the top of the list (a new search), rather than staying where you'd scrolled.
function renderSearch(message = '', toTop = false) {
  const list = $('#friend-search-results');
  const input = $('#friend-search-input');
  const scrolled = list.scrollTop;
  const browsing = !searchQuery;
  const active = searchResults[searchActive];
  searchResults = searchResults.filter((u) => !linked(u));
  searchActive = active ? searchResults.indexOf(active) : -1;
  if (searchActive < 0 && active && searchResults.length) searchActive = 0;
  list.textContent = '';
  list.hidden = false;
  list.classList.toggle('all-players', browsing);
  input.setAttribute('aria-expanded', 'true');
  if (!searchResults.length) {
    const li = document.createElement('li');
    li.className = 'search-empty';
    li.textContent = message || (browsing ? 'Nobody else to add right now.' : `No players to add start with “${searchQuery}”.`);
    list.append(li);
    input.removeAttribute('aria-activedescendant');
    return;
  }
  if (browsing) {
    const head = document.createElement('li');
    head.className = 'search-heading';
    head.setAttribute('role', 'presentation');
    head.textContent = 'Players to add';
    list.append(head);
  }
  searchResults.forEach((u, i) => {
    const li = document.createElement('li');
    li.className = 'search-result';
    li.id = `search-result-${i}`;
    li.setAttribute('role', 'option');
    li.setAttribute('aria-selected', String(i === searchActive));
    if (i === searchActive) li.classList.add('active');
    const name = document.createElement('span');
    name.className = 'search-name';
    // What you typed in bold, then the rest of the name.
    const typed = document.createElement('strong');
    typed.textContent = u.username.slice(0, searchQuery.length);
    const rest = u.username.slice(searchQuery.length);
    if (isCreator(u.username)) name.append(nameWithCreatorTag(typed, rest));
    else name.append(typed, rest);
    const rating = document.createElement('span');
    rating.className = 'rating-pill';
    rating.textContent = u.rating;
    const relation = relationOf(u);
    // Tapping the player opens their profile; the button on the right adds them (or accepts,
    // or opens your messages if you're already friends).
    const action = document.createElement('button');
    action.type = 'button';
    action.tabIndex = -1; // the arrow keys and Enter in the box do this from the keyboard
    action.className = `search-action relation-${relation || 'none'}`;
    action.textContent = RELATION_TEXT[relation] || 'Add';
    action.addEventListener('click', (e) => { e.stopPropagation(); pickSearchResult(i); });
    li.append(avatarEl(u, '30px'), name, rating, action);
    li.addEventListener('mousedown', (e) => e.preventDefault()); // keep the focus in the box
    li.addEventListener('click', () => openProfile(u));
    list.append(li);
  });
  // At most five players show at once; scroll the box for the rest. The height is measured from
  // the rows themselves, so it stays exactly five whatever the font or screen. (On a short screen
  // it's still no taller than half of it.)
  const rows = list.querySelectorAll('.search-result');
  if (rows.length > SEARCH_VISIBLE) {
    const last = rows[SEARCH_VISIBLE - 1];
    const box = getComputedStyle(list);
    const height = parseFloat(box.borderTopWidth) + last.offsetTop + last.offsetHeight + parseFloat(box.paddingBottom) + parseFloat(box.borderBottomWidth);
    list.style.maxHeight = `min(${Math.ceil(height)}px, 50vh)`;
  } else {
    list.style.maxHeight = '';
  }
  list.scrollTop = toTop ? 0 : scrolled;
  if (searchActive >= 0) {
    input.setAttribute('aria-activedescendant', `search-result-${searchActive}`);
    const active = $(`#search-result-${searchActive}`);
    // Keep the highlighted player in view (arrow keys), without scrolling the page.
    if (active.offsetTop < list.scrollTop) list.scrollTop = active.offsetTop;
    else if (active.offsetTop + active.offsetHeight > list.scrollTop + list.clientHeight) list.scrollTop = active.offsetTop + active.offsetHeight - list.clientHeight;
  }
}

async function pickSearchResult(i) {
  const u = searchResults[i];
  if (!u) return;
  const relation = relationOf(u);
  if (relation === 'friend') { hideSearch(); $('#friend-search-input').value = ''; openDm(u.username); return; }
  if (relation === 'requested') { $('#friends-error').textContent = `You already asked ${u.username}. Waiting for them to accept.`; return; }
  if (relation === 'blocked') { $('#friends-error').textContent = `You blocked ${u.username}. Unblock them in the Blocked list below first.`; return; }
  const browsing = !searchQuery;
  await friendAction(async () => {
    const data = await api.addFriend(u.username); // also accepts their request if they asked first
    // From the list of every player, stay where you were (it shows "Requested" now); after a
    // search, clear the box and go back to every player.
    if (!browsing) { $('#friend-search-input').value = ''; showAllPlayers(); }
    return data;
  });
}

function onSearchKey(e) {
  if (e.key === 'Escape') { hideSearch(); return; }
  if (!searchResults.length || (e.key !== 'ArrowDown' && e.key !== 'ArrowUp')) return;
  e.preventDefault();
  const n = searchResults.length;
  searchActive = e.key === 'ArrowDown' ? (searchActive + 1) % n : (searchActive - 1 + n) % n;
  renderSearch();
}

// Enter or the Add button: the highlighted match, or else exactly the name typed.
async function submitAddFriend(e) {
  e.preventDefault();
  const input = $('#friend-search-input');
  const name = input.value.trim();
  if (!name) return;
  const exact = searchResults.findIndex((u) => u.username.toLowerCase() === name.toLowerCase());
  const pick = searchActive >= 0 && searchQuery.toLowerCase() === name.toLowerCase() ? searchActive : exact;
  if (pick >= 0) { await pickSearchResult(pick); return; }
  await friendAction(async () => {
    const data = await api.addFriend(name);
    input.value = '';
    showAllPlayers();
    return data;
  });
}

async function refreshFriends() {
  try {
    const data = await api.getFriends();
    friendData = toFriendData(data);
    renderNav();
    renderFriendOptions();
    hooks.changed();
  } catch (err) {
    if (err.status === 401) signOutLocally();
  }
}

// ---------- messages ----------

export async function openDm(username, errorText = '') {
  if (!signedIn()) return openLogin();
  const f = friendNamed(username);
  if (!f) return showScreen('friends');
  showScreen('dm');
  dmWith = f.username;
  dmMessages = [];
  dmReadUpTo = 0;
  dmOutbox = [];
  dmTools.reset();
  dmReplies.reset();
  dmHasMore = false;
  $('#dm-error').textContent = errorText;
  $('#dm-input').value = '';
  sizeTyped($('#dm-input'));
  renderDmHead();
  renderDm();
  renderDmTyping();
  try {
    const { messages, hasMore, now } = await api.getMessages(f.username);
    setServerTime(now);
    if (dmWith !== f.username) return;
    dmMessages = messages;
    dmHasMore = hasMore;
    renderDm(true);
    markDmRead();
  } catch (err) {
    $('#dm-error').textContent = err.message;
  }
  if (matchMedia('(hover: hover)').matches) $('#dm-input').focus();
}

async function loadOlder() {
  if (!dmMessages.length) return;
  const name = dmWith;
  try {
    const { messages, hasMore } = await api.getMessages(name, dmMessages[0].id);
    if (dmWith !== name) return;
    const log = $('#dm-log');
    const fromBottom = log.scrollHeight - log.scrollTop;
    dmMessages = [...messages.filter((m) => m.id < dmMessages[0].id), ...dmMessages];
    dmHasMore = hasMore;
    renderDm();
    log.scrollTop = log.scrollHeight - fromBottom; // stay where you were
  } catch (err) {
    $('#dm-error').textContent = err.message;
  }
}

function renderDmHead() {
  const f = friendNamed(dmWith);
  if (!f) return;
  const open = document.createElement('button');
  open.type = 'button';
  open.className = 'dm-profile';
  open.setAttribute('aria-label', `${f.username}'s profile`);
  open.append(avatarEl(f, '34px'), f.username);
  open.addEventListener('click', () => openProfile(f));
  $('#dm-name').replaceChildren(open);
  const meta = $('#dm-meta');
  meta.textContent = '';
  const dot = document.createElement('span');
  dot.className = `presence${f.online ? ' online' : ''}`;
  meta.append(dot, `${isCreator(f.username) ? 'Site creator · ' : ''}${f.online ? 'Online' : 'Offline'} · rating ${f.rating} · ${record(f)}`);
}

// Unsending and editing my messages (js/message-edit.js).
const dmTools = messageTools({
  log: () => dmReplies.log(),
  redraw: () => renderDm(),
  error: (text) => { $('#dm-error').textContent = text; },
});

// Replies (js/replies.js).
const dmReplies = replyTools({
  log: $('#dm-log'),
  input: $('#dm-input'),
  redraw: () => renderDm(),
  find: (id) => dmMessages.find((m) => m.id === id),
  // Opening a thread that starts further back than what's loaded: load back to its start.
  load: async (id) => {
    const name = dmWith;
    while (dmWith === name && dmReplies.thread() === id && dmHasMore && dmMessages.length && dmMessages[0].id > id) {
      const first = dmMessages[0].id;
      await loadOlder();
      if (dmMessages[0]?.id === first) return; // couldn't load any more
    }
  },
});

// The message a thread started from, as the line above a reply shows it.
function dmQuote(m) {
  const first = dmMessages.find((x) => x.id === m.replyTo.id) || m.replyTo;
  const mine = Boolean(first.from) && first.from.toLowerCase() === me?.username.toLowerCase();
  return { gone: first.gone, unsent: first.unsent, text: first.code ? 'Game invitation' : first.text, mine, who: mine ? 'you' : first.from };
}

// A message of the open conversation, as message-edit.js wants it.
function dmMessage(m, mine) {
  const name = dmWith;
  const done = ({ message }) => { if (dmWith === name) updateMessage(message); };
  return {
    key: `dm-${m.id}`,
    m,
    mine,
    open: true,
    who: m.from,
    latest: () => (dmWith === name ? dmMessages.find((x) => x.id === m.id) : undefined),
    change: (fields) => patchDm(name, m.id, fields),
    edit: async (text) => done(await api.editMessage(name, m.id, text)),
    unsend: async () => done(await api.unsendMessage(name, m.id)),
  };
}

function renderDm(scrollToEnd = false) {
  const myName = me ? me.username.toLowerCase() : '';
  const waiting = dmOutbox.filter((o) => !dmMessages.some((m) => m.id > o.afterId && m.from.toLowerCase() === myName && m.text === o.text));
  const all = [...dmMessages, ...waiting];
  const redrawn = dmTools.beforeRedraw();
  const toEnd = scrollToEnd || waiting.length > 0;
  drawDm($('#dm-log'), all, toEnd);
  const thread = dmReplies.pick(all);
  if (thread) drawDm(dmReplies.log(), thread, toEnd, true);
  redrawn();
}

// Fills a box with messages: the conversation, or the thread open over it (inThread).
function drawDm(log, all, toEnd, inThread = false) {
  const myName = me ? me.username.toLowerCase() : '';
  const nearBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
  const previousTop = log.scrollTop;
  log.textContent = '';

  if (dmHasMore && !inThread) {
    const li = document.createElement('li');
    li.className = 'dm-older';
    li.append(button('Show earlier messages', false, loadOlder));
    log.append(li);
  }
  if (!all.length) {
    const empty = document.createElement('li');
    empty.className = 'chat-empty';
    empty.textContent = `Say hi to ${dmWith}.`;
    log.append(empty);
  }
  const receipts = receiptLabels(dmMessages.filter((m) => m.from.toLowerCase() === myName && !m.unsent));
  let before = null; // when the message above was sent
  all.forEach((m, i) => {
    const mine = m.from.toLowerCase() === myName;
    const at = m.at ? new Date(m.at) : new Date();
    const stamped = needsStamp(at, before);
    if (stamped) log.append(stampLine(at));
    before = at;
    const prev = all[i - 1];
    const x = m.pending || m.code ? null : dmMessage(m, mine);
    if (m.unsent) { log.append(dmTools.unsentLine(x)); return; }
    const continued = prev && !prev.unsent && prev.from === m.from && !stamped && (inThread || !m.replyTo);
    if (m.replyTo && !inThread) log.append(dmReplies.lead(m, stamped ? null : prev, mine, prev?.from.toLowerCase() === myName, () => dmQuote(m)));
    const li = document.createElement('li');
    li.className = `msg${mine ? ' mine' : ''}${m.pending ? ' sending' : ''}${continued ? ' continued' : ''}${m.code ? ' invite' : ''}`;
    if (!m.pending) li.dataset.id = m.id;
    li.dataset.time = timeText(at);
    if (!m.pending) li.classList.add('can-reply');
    const editor = x && inThread === Boolean(dmReplies.thread()) && dmTools.editor(x);
    if (editor) {
      li.classList.add('being-edited');
      li.append(editor);
      log.append(li);
      return;
    }
    const text = document.createElement('p');
    text.className = 'msg-text';
    text.title = at.toLocaleString();
    if (m.code) {
      text.textContent = mine ? `You invited ${dmWith} to a game` : `${m.from} invited you to a game`;
      const settings = inviteSettings(m, mine);
      if (settings) text.append(settings);
      text.append(inviteActions(m, mine));
    } else {
      text.textContent = m.text;
      sizeEmoji(text, m.text);
    }
    // Reactions: double-tap or right-click a message to react (not one still being sent).
    if (!m.pending) {
      const current = () => (m.reactions || []).find((r) => r.from.toLowerCase() === myName)?.emoji || '';
      const pick = (emoji) => reactToDm(m, emoji);
      const actions = () => [...dmReplies.actions(m), ...(x ? dmTools.actions(x, text) : [])];
      reactable(text, { key: `dm-${m.id}`, current, pick, actions, focusable: true });
      const pill = reactionsPill((m.reactions || []).map((r) => ({
        emoji: r.emoji,
        mine: r.from.toLowerCase() === myName,
        who: r.from.toLowerCase() === myName ? 'You' : r.from,
      })), () => openPicker(text, current(), pick, actions()));
      if (pill) { text.append(pill); li.classList.add('has-reactions'); }
    }
    li.append(text);
    if (x) dmTools.addEdits(x, li, text);
    if (!inThread) dmReplies.addCount(li, m, all);
    if (receipts.has(m.id)) { li.append(receiptLine(receipts.get(m.id))); li.classList.add('has-receipt'); }
    log.append(li);
  });
  log.scrollTop = toEnd || nearBottom ? log.scrollHeight : previousTop;
}

// How the invited game is set up, so the friend knows before accepting: which side they play,
// rated or not, and whether others can watch. (Invitations sent before this have no settings.)
function inviteSettingsText(settings, mine) {
  const who = mine ? 'They' : 'You';
  const side = settings.side === 'random'
    ? 'Sides picked at random'
    : `${who} play ${settings.side} (${settings.side === 'X' ? 'move first' : 'move second'})`;
  return [
    side,
    settings.rated ? 'Rated' : 'Unrated (just for fun)',
    settings.watchable ? 'Others can watch' : 'Private (no spectators)',
  ];
}

function inviteSettings(m, mine) {
  const settings = m.invite && m.invite.settings;
  if (!settings) return null;
  const list = document.createElement('ul');
  list.className = 'invite-settings';
  list.setAttribute('aria-label', 'Game settings');
  for (const line of inviteSettingsText(settings, mine)) {
    const li = document.createElement('li');
    li.textContent = line;
    list.append(li);
  }
  return list;
}

// The buttons on a game invitation, from where it stands (m.invite.status, kept by the server):
//   waiting     the invited friend gets a green Accept and a red Reject; whoever sent it gets
//               Open (if the game is on this device), or "Waiting"
//   rejected    "Rejected", in red
//   playing     a black Continue, back to the game
//   finished    "You won!" in green, "You lost!" in red, or "Draw": opens the finished game
//   cancelled   closed before the friend joined; unfinished: deleted before it ended
function inviteActions(m, mine) {
  const invite = m.invite || { status: 'waiting' };
  const box = document.createElement('span');
  box.className = 'invite-actions';
  const tag = (label, kind) => {
    const s = document.createElement('span');
    s.className = `invite-tag${kind ? ` invite-tag-${kind}` : ''}`;
    s.textContent = label;
    return s;
  };
  const coloured = (b, kind) => { b.classList.remove('btn-primary'); b.classList.add(`btn-${kind}`); return b; };
  const showError = (err) => { $('#dm-error').textContent = inviteError(err); };
  const myName = me ? me.username.toLowerCase() : '';

  if (invite.status === 'waiting' && !mine) {
    box.append(
      coloured(button('Accept', false, async () => {
        $('#dm-error').textContent = '';
        try { await hooks.joinInvite(m.code); } catch (err) { showError(err); }
      }), 'ok'),
      coloured(button('Reject', false, async () => {
        $('#dm-error').textContent = '';
        const name = dmWith;
        try {
          const { message } = await api.rejectInvite(name, m.id);
          if (dmWith === name) updateMessage(message);
        } catch (err) { showError(err); }
      }), 'bad'),
    );
  } else if (invite.status === 'waiting') {
    box.append(hooks.isMyGame(m.code) ? button('Open', false, () => hooks.openGame(m.code)) : tag('Waiting'));
  } else if (invite.status === 'rejected') {
    box.append(tag('Rejected', 'bad'));
  } else if (invite.status === 'playing') {
    box.append(button('Continue', true, () => hooks.openGame(m.code)));
  } else if (invite.status === 'finished') {
    const won = invite.winner && invite.winner !== 'draw' && invite.winner.toLowerCase() === myName;
    const label = invite.winner === 'draw' ? 'Draw' : won ? 'You won!' : 'You lost!';
    const kind = invite.winner === 'draw' ? null : won ? 'ok' : 'bad';
    if (invite.gameId) {
      const b = button(label, false, () => hooks.openReplay(invite.gameId, `dm:${dmWith}`).catch(showError));
      box.append(kind ? coloured(b, kind) : b);
    } else {
      box.append(tag(label, kind));
    }
  } else {
    box.append(tag(invite.status === 'unfinished' ? 'Not finished' : 'Cancelled'));
  }
  return box;
}

async function submitDm(e) {
  e.preventDefault();
  const input = $('#dm-input');
  const text = input.value.trim();
  if (!text || !dmWith) return;
  input.value = '';
  sizeTyped(input);
  $('#dm-error').textContent = '';
  typingTo = null; // the message itself tells them I stopped typing
  const thread = dmReplies.thread();
  const replyTo = dmReplies.target(dmMessages);
  const local = { id: `local-${++localId}`, from: me.username, text, pending: true, ...(thread ? { replyTo: dmMessages.find((m) => m.replyTo?.id === thread)?.replyTo || { id: thread } } : {}), afterId: dmMessages.length ? dmMessages[dmMessages.length - 1].id : 0 };
  dmOutbox.push(local);
  renderDm();
  const name = dmWith;
  try {
    const { message } = await api.sendMessage(name, text, replyTo);
    dmOutbox = dmOutbox.filter((m) => m !== local);
    if (dmWith === name && !dmMessages.some((m) => m.id === message.id)) dmMessages.push(message);
    renderDm();
  } catch (err) {
    dmOutbox = dmOutbox.filter((m) => m !== local);
    if (dmWith === name) {
      dmReplies.putBack(text, thread);
      $('#dm-error').textContent = err.message;
      renderDm();
    }
  }
}

// Block from a conversation: ends the friendship, deletes your messages, and stops them sending
// requests, finding you or joining your games.
async function blockDmFriend() {
  const name = dmWith;
  if (!name || !confirm(`Block ${name}? You stop being friends, your messages with them are deleted, and they can't send you requests, find you in search or join your games. You can unblock them later.`)) return;
  try {
    friendData = toFriendData(await api.blockUser(name));
    renderNav();
    renderFriendOptions();
    showScreen('friends');
  } catch (err) {
    $('#dm-error').textContent = err.message;
  }
}

async function removeDmFriend() {
  const name = dmWith;
  if (!name || !confirm(`Remove ${name} as a friend? Your messages with them are deleted.`)) return;
  try {
    const data = await api.removeFriend(name);
    friendData = toFriendData(data);
    renderNav();
    renderFriendOptions();
    showScreen('friends');
  } catch (err) {
    $('#dm-error').textContent = err.message;
  }
}

// ---------- your account ----------

function renderAccount() {
  if (!me) return;
  $('#account-name').textContent = me.username;
  $('#account-creator').hidden = !isCreator(me.username);
  $('#account-avatar').replaceChildren(avatarEl(me, '64px'));
  renderBio();
  renderAvatarPicker();
  renderStats($('#account-stats'), me);
}

// A player's rating and record, as on Your account and their profile.
function renderStats(box, u) {
  box.textContent = '';
  const stat = (value, label, big) => {
    const el = document.createElement('div');
    el.className = `stat${big ? ' stat-big' : ''}`;
    const v = document.createElement('span');
    v.className = 'stat-num';
    v.textContent = value;
    const l = document.createElement('span');
    l.className = 'stat-label';
    l.textContent = label;
    el.append(v, l);
    box.append(el);
  };
  const n = (v) => (v == null ? '…' : v);
  stat(n(u.rating), 'Rating', true);
  stat(n(u.games), u.games === 1 ? 'Rated game' : 'Rated games');
  stat(n(u.wins), u.wins === 1 ? 'Win' : 'Wins');
  stat(n(u.losses), u.losses === 1 ? 'Loss' : 'Losses');
  stat(n(u.draws), u.draws === 1 ? 'Draw' : 'Draws');
}

// ---------- your bio ----------

// One line under your name (up to MAX_BIO characters) that other players see on your profile.
function renderBio() {
  const editing = !$('#bio-form').hidden;
  const bio = me?.bio || '';
  $('#account-bio').textContent = bio;
  $('#account-bio').hidden = !bio || editing;
  $('#bio-edit').textContent = bio ? 'Edit bio' : 'Add a bio';
  $('#bio-edit').hidden = editing;
}

function openBioEditor() {
  $('#bio-form').hidden = false;
  $('#bio-error').textContent = '';
  $('#bio-input').value = me?.bio || '';
  updateBioCount();
  renderBio();
  $('#bio-input').focus();
}

function closeBioEditor() {
  $('#bio-form').hidden = true;
  renderBio();
  $('#bio-edit').focus();
}

function updateBioCount() {
  $('#bio-count').textContent = `${$('#bio-input').value.length}/${MAX_BIO}`;
}

async function submitBio(e) {
  e.preventDefault();
  const bio = cleanBio($('#bio-input').value);
  if (bio.length > MAX_BIO) { $('#bio-error').textContent = `Bios are at most ${MAX_BIO} characters.`; return; }
  const save = $('#bio-form').querySelector('[type=submit]');
  save.disabled = true;
  $('#bio-error').textContent = '';
  try {
    const { user: u } = await api.setBio(bio);
    me = u;
    closeBioEditor();
  } catch (err) {
    if (err.status === 401) { signOutLocally(); return; }
    $('#bio-error').textContent = err.message;
  } finally {
    save.disabled = false;
  }
}

// ---------- other players' profiles ----------

// Tapping a player (friends, search, messages, Top players) shows their picture, bio, rating and
// record, with a button to add them (or message them, if you're friends). Back returns to
// wherever you were. Your own name opens Your account.
let profile = null;      // the player showing: what we know so far, then the server's copy
let profileFrom = null;  // the screen it was opened from
let profileFromDm = null;

export async function openProfile(user) {
  const name = typeof user === 'string' ? user : user?.username;
  if (!name) return;
  if (me && name.toLowerCase() === me.username.toLowerCase()) return showScreen('account');
  if (screen !== 'profile') { profileFrom = screen; profileFromDm = dmWith; }
  // Show what we already have (from the list it was tapped in) straight away.
  profile = typeof user === 'object' ? { ...user } : { username: name };
  $('#profile-error').textContent = '';
  $('#admin-delete-form').reset();
  $('#admin-delete-error').textContent = '';
  $('#profile-admin').open = false;
  showScreen('profile');
  try {
    const { user: u } = await api.getProfile(name);
    if (screen !== 'profile' || profile?.username.toLowerCase() !== name.toLowerCase()) return;
    profile = u;
    renderProfile();
  } catch (err) {
    if (screen !== 'profile' || profile?.username.toLowerCase() !== name.toLowerCase()) return;
    $('#profile-error').textContent = err.status === 404 ? 'This player isn\'t available.' : err.message;
  }
}

function renderProfile() {
  if (!profile) return;
  $('#profile-name').textContent = profile.username;
  $('#profile-creator').hidden = !isCreator(profile.username);
  $('#profile-avatar').replaceChildren(avatarEl(profile, '64px'));
  $('#profile-bio').textContent = profile.bio || '';
  $('#profile-bio').hidden = !profile.bio;
  renderStats($('#profile-stats'), profile);
  renderProfileActions();
  // Admin: only the site's creator sees this (the server checks too), on anyone but themselves.
  // It shows even when the player has blocked the creator and their profile isn't available.
  $('#profile-admin').hidden = !(signedIn() && isCreator(me?.username) && !isCreator(profile.username));
}

// Admin: the site's creator deletes this player's account, after typing their own password.
// Two buttons: "Just delete", or "Remove: inappropriate username", which also stops anyone using
// that username again and emails the player why.
async function submitAdminDelete(e) {
  e.preventDefault();
  const form = e.currentTarget;
  const error = $('#admin-delete-error');
  error.textContent = '';
  const name = profile?.username;
  if (!name) return;
  const badName = e.submitter?.value === 'username';
  const question = badName
    ? `Remove ${name}'s account because of its username? Their rating, friends and messages are deleted, nobody can use the username "${name}" again, and they're emailed why. This can't be undone.`
    : `Delete ${name}'s account for good? Their rating, friends and messages are deleted too. This can't be undone.`;
  if (!confirm(question)) return;
  const buttons = form.querySelectorAll('button[type="submit"]');
  buttons.forEach((b) => { b.disabled = true; });
  try {
    await api.adminDeleteAccount(name, form.password.value, badName ? 'username' : undefined);
    form.reset();
    alert(badName ? `${name}'s account was removed, and the username can't be used again.` : `${name}'s account was deleted.`);
    if (profile?.username === name) leaveProfile();
  } catch (err) {
    error.textContent = err.message;
  } finally {
    buttons.forEach((b) => { b.disabled = false; });
  }
}

// The buttons under a profile, from how you're related to them.
function renderProfileActions() {
  const box = $('#profile-actions');
  box.textContent = '';
  if (!profile || !signedIn()) return;
  const name = profile.username;
  const note = (text) => {
    const p = document.createElement('p');
    p.className = 'profile-note';
    p.textContent = text;
    box.append(p);
  };
  const relation = relationOf(profile);
  if (relation === 'friend') {
    note('Friends');
    box.append(button('Play', false, () => hooks.playFriend(name)), button('Message', true, () => openDm(name)));
  } else if (relation === 'incoming') {
    note('Wants to be friends');
    box.append(button('Decline', false, () => friendAction(() => api.removeFriend(name))),
      button('Accept', true, () => friendAction(() => api.addFriend(name))));
  } else if (relation === 'requested') {
    note('Waiting for them to accept');
    box.append(button('Cancel request', false, () => friendAction(() => api.removeFriend(name))));
  } else if (relation === 'blocked') {
    note('Blocked');
    box.append(button('Unblock', false, () => friendAction(() => api.unblockUser(name))));
  } else {
    box.append(button('Add friend', true, () => friendAction(() => api.addFriend(name))));
  }
}

function leaveProfile() {
  const from = profileFrom;
  profile = null;
  if (from === 'dm' && profileFromDm && friendNamed(profileFromDm)) return openDm(profileFromDm);
  if (from === 'friends' || from === 'dm') return showScreen('friends');
  if (from === 'account') return showScreen('account');
  if (from && from !== 'game' && from !== 'profile' && from !== 'replay') return hooks.show(from);
  hooks.back();
}

// ---------- settings ----------

// Settings: appearance, notifications, password, recovery email, your data, deleting the account
// and logging out. Back returns to Your account if that's where it was opened from.
let settingsFrom = null;

function openSettings() {
  settingsFrom = screen;
  showScreen('settings');
}

function leaveSettings() {
  if (settingsFrom === 'account') showScreen('account');
  else hooks.back();
}

// ---------- notifications ----------

// Opened from a notification (js/pwa.js): show that conversation, waiting for the friends list
// if it hasn't arrived yet.
let pendingDm = null;
export function openDmSoon(username) {
  if (!signedIn() && !token) return;
  if (friendNamed(username)) openDm(username);
  else pendingDm = username;
}

async function renderNotifications(keepError = false) {
  const text = $('#notify-text');
  const toggle = $('#notify-toggle');
  if (!keepError) $('#notify-error').textContent = '';
  const about = "Get a notification for friend requests, when a friend messages you, invites you to a game or is waiting in the lobby, and when it's your turn in a game you've closed.";
  if (!push.supported()) {
    toggle.hidden = true;
    text.textContent = push.isIos() && !push.isInstalledApp()
      ? 'To get notifications on iPhone or iPad, add this game to your Home Screen: tap the Share button, then "Add to Home Screen". Open it from there and turn notifications on here.'
      : "This browser can't show notifications.";
    return;
  }
  if (push.permission() === 'denied') {
    toggle.hidden = true;
    text.textContent = "Notifications are blocked for this site. Allow them in your browser's or phone's settings to turn them on.";
    return;
  }
  const on = await push.isOn();
  text.textContent = on ? `On for this device, and they stay on until you turn them off here, whoever logs in. ${about.replace('Get a notification', "You'll get a notification")} You won't get them on a device while the app is open on it: they show inside the app instead.` : about;
  toggle.hidden = false;
  toggle.textContent = on ? 'Turn off notifications' : 'Turn on notifications';
  toggle.dataset.on = on ? '1' : '';
  $('#notify-test').hidden = !on;
}

// "Send a test notification": one to each of this account's devices with notifications on, and
// what Apple's (or Google's...) server said. Links this device to the account first, in case
// that link was lost.
async function testNotification() {
  const button = $('#notify-test');
  const out = $('#notify-result');
  button.disabled = true;
  out.textContent = 'Sending…';
  $('#notify-error').textContent = '';
  try {
    await push.relink();
    const { results } = await api.testPush();
    out.textContent = describePushResults(results);
  } catch (err) {
    out.textContent = '';
    $('#notify-error').textContent = err.message;
  } finally {
    button.disabled = false;
  }
}

function describePushResults(results) {
  if (!results.length) return "No device with notifications on is linked to this account. Turn notifications off and on again on this device.";
  const ok = results.filter((r) => r.result === 'sent');
  const bad = results.filter((r) => r.result !== 'sent');
  const lines = [];
  if (ok.length) {
    lines.push(`Sent to ${ok.length} device${ok.length === 1 ? '' : 's'} (${[...new Set(ok.map((r) => r.service))].join(', ')}). It should show up within a few seconds, even with the app open. If it doesn't, check that notifications are allowed for this app in your phone's or computer's settings, and that Focus or Do Not Disturb is off.`);
  }
  for (const r of bad) {
    if (r.result === 'gone') lines.push(`A device's notification address had expired (${r.service}), so it was removed. Turn notifications off and on again on that device.`);
    else lines.push(`${r.service} didn't accept it (${r.status || 'no answer'}${r.reason ? `: ${r.reason}` : ''}).`);
  }
  return lines.join(' ');
}

async function toggleNotifications() {
  const toggle = $('#notify-toggle');
  toggle.disabled = true;
  $('#notify-error').textContent = '';
  try {
    if (toggle.dataset.on) await push.turnOff();
    else await push.turnOn();
  } catch (err) {
    // Our own explanations are plain Errors; the browser's (DOMException) are technical.
    $('#notify-error').textContent = err instanceof DOMException || !err?.message
      ? "Couldn't turn on notifications on this device. Try again in a moment."
      : err.message;
  } finally {
    toggle.disabled = false;
    if (screen === 'settings') renderNotifications(true);
  }
}

// ---------- profile picture ----------

// A grid of the pictures (and letter colours) to choose from, drawn for `username`.
function renderPicker(box, username, chosen, onPick) {
  box.textContent = '';
  const ids = avatarsFor(username);
  const current = ids.includes(chosen) ? chosen : DEFAULT_AVATAR;
  for (const id of ids) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'avatar-choice';
    b.setAttribute('role', 'radio');
    b.setAttribute('aria-checked', String(id === current));
    b.setAttribute('aria-label', AVATAR_LABELS[id]);
    b.title = AVATAR_LABELS[id];
    b.tabIndex = id === current ? 0 : -1;
    b.append(avatarEl({ username, avatar: id }, '44px'));
    b.addEventListener('click', () => onPick(id));
    box.append(b);
  }
}

// On the account page: picking one saves it at once.
function renderAvatarPicker() {
  renderPicker($('#avatar-picker'), me.username, me.avatar, chooseAvatar);
}

// Creating an account: the picture you'll start with (saved with the account).
let signupAvatar = DEFAULT_AVATAR;
function renderSignupPicker() {
  renderPicker($('#signup-avatar-picker'), $('#login-form').username.value.trim() || '?', signupAvatar, pickSignupAvatar);
}
function pickSignupAvatar(id) {
  signupAvatar = id;
  renderSignupPicker();
  $('#signup-avatar-picker [aria-checked="true"]')?.focus();
}

async function chooseAvatar(id) {
  if (!me || me.avatar === id) return;
  const before = me.avatar;
  $('#avatar-error').textContent = '';
  me = { ...me, avatar: id }; // show it straight away
  renderNav();
  renderAccount();
  $(`#avatar-picker [aria-checked="true"]`)?.focus();
  try {
    const { user: u } = await api.setAvatar(id);
    me = u;
    saveAuth();
    renderNav();
    if (screen === 'account') renderAccount();
    hooks.changed();
  } catch (err) {
    me = { ...me, avatar: before };
    renderNav();
    renderAccount();
    $('#avatar-error').textContent = err.message;
  }
}

// Arrow keys move between the pictures (a radio group). username() says whose pictures they are.
function pickerKeys(current, choose, username) {
  return (e) => {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
    if (!step) return;
    e.preventDefault();
    const ids = avatarsFor(username());
    const i = Math.max(0, ids.indexOf(current()));
    choose(ids[(i + step + ids.length) % ids.length]);
  };
}

// ---------- game history ----------

let history = [];
let historyMore = false;

// The first page (or, with `more`, the next one) of my finished games.
async function loadHistory(more = false) {
  $('#history-error').textContent = '';
  try {
    const before = more && history.length ? history[history.length - 1].id : undefined;
    const { games, hasMore } = await api.getHistory(before);
    history = more ? [...history, ...games] : games;
    historyMore = hasMore;
    renderHistory();
  } catch (err) {
    if (err.status === 401) signOutLocally();
    else $('#history-error').textContent = err.message;
  }
}

function renderHistory() {
  const list = $('#history-list');
  list.textContent = '';
  for (const g of history) {
    const me = g.you;
    const them = me === 'X' ? 'O' : 'X';
    const opp = g[them];
    const won = g.winner === me;
    const result = g.winner === 'draw' ? 'Draw' : won ? 'Won' : 'Lost';
    const how = g.reason === 'forfeit' ? (won ? 'they left' : 'you left') : g.reason === 'agreed' ? 'agreed' : '';

    const li = document.createElement('li');
    li.className = 'lobby-item history-item';
    const open = document.createElement('button');
    open.type = 'button';
    open.className = 'history-open';
    open.setAttribute('aria-label', `Replay: ${result} against ${opp.name}`);
    const badge = document.createElement('span');
    badge.className = `history-result result-${g.winner === 'draw' ? 'draw' : won ? 'won' : 'lost'}`;
    badge.textContent = result;
    const info = document.createElement('span');
    info.className = 'history-info';
    const names = document.createElement('span');
    names.className = 'lobby-names';
    names.append(`vs ${opp.name}`);
    if (opp.rating != null) {
      const pill = document.createElement('span');
      pill.className = 'rating-pill';
      pill.textContent = opp.rating;
      names.append(' ', pill);
    }
    const meta = document.createElement('span');
    meta.className = 'meta';
    const date = new Date(g.endedAt).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
    meta.textContent = [how, `${g.moveCount} move${g.moveCount === 1 ? '' : 's'}`, `you played ${me}`, date].filter(Boolean).join(' · ');
    info.append(names, meta);
    const change = document.createElement('span');
    change.className = 'history-change';
    const mine = g[me];
    if (g.rated && mine.ratingAfter != null) {
      const d = mine.ratingAfter - mine.rating;
      change.textContent = d > 0 ? `+${d}` : d < 0 ? `−${-d}` : '±0';
      change.classList.add(d > 0 ? 'up' : d < 0 ? 'down' : 'same');
    } else {
      change.textContent = 'Unrated';
      change.classList.add('unrated');
    }
    open.append(badge, info, change);
    open.addEventListener('click', () => {
      hooks.openReplay(g.id).catch((err) => { $('#history-error').textContent = err.message; });
    });
    li.append(open);
    list.append(li);
  }
  if (!history.length) {
    const li = document.createElement('li');
    li.className = 'lobby-empty';
    li.textContent = "No games yet. Games you play while logged in are saved here, and you can replay them move by move.";
    list.append(li);
  }
  $('#history-more').hidden = !historyMore;
}

async function submitPassword(e) {
  e.preventDefault();
  const form = e.currentTarget;
  const error = $('#password-error');
  error.textContent = '';
  const problem = passwordProblem(form.newPassword.value, me?.username);
  if (problem) { error.textContent = problem; return; }
  try {
    await api.changePassword(form.oldPassword.value, form.newPassword.value);
    form.reset();
    form.closest('details').open = false;
    error.textContent = '';
    alert('Password changed.');
  } catch (err) {
    error.textContent = err.message;
  }
}

async function submitDelete(e) {
  e.preventDefault();
  const form = e.currentTarget;
  $('#delete-error').textContent = '';
  if (!confirm('Delete your account for good? Your rating, friends and messages are deleted too.')) return;
  try {
    await api.deleteAccount(form.password.value);
    form.reset();
    signOutLocally();
  } catch (err) {
    $('#delete-error').textContent = err.message;
  }
}

// Everything stored about you, saved as a JSON file.
async function downloadData() {
  $('#data-error').textContent = '';
  try {
    const { export: data } = await api.exportData();
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `ultimate-tic-tac-toe-${me.username}.json`;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  } catch (err) {
    $('#data-error').textContent = err.message;
  }
}

async function logOutEverywhere() {
  if (!confirm('Log out on every device, this one too?')) return;
  $('#data-error').textContent = '';
  try {
    await api.logoutEverywhere();
    signOutLocally();
  } catch (err) {
    $('#data-error').textContent = err.message;
  }
}

async function logOut() {
  api.logout().catch(() => {});
  signOutLocally();
}

// ---------- startup ----------

export async function init(h) {
  hooks = h;
  $('#go-login').addEventListener('click', () => openLogin());
  // Tapping the button for the screen you're already on (Friends, your account or Settings)
  // takes you home.
  $('#go-friends').addEventListener('click', () => {
    if (screen === 'friends') return hooks.show('home');
    showScreen('friends');
    refreshFriends().then(() => screen === 'friends' && renderFriends());
  });
  $('#go-account').addEventListener('click', () => (screen === 'account' ? hooks.show('home') : showScreen('account')));
  $('#go-settings').addEventListener('click', () => (screen === 'settings' ? hooks.show('home') : openSettings()));
  $('#account-settings').addEventListener('click', openSettings);
  $('#settings-back').addEventListener('click', leaveSettings);
  for (const b of document.querySelectorAll('[data-social-back]')) b.addEventListener('click', () => hooks.back());
  $('#login-form').addEventListener('submit', submitLogin);
  $('#login-form').addEventListener('change', (e) => { if (e.target.name === 'mode') { $('#login-error').textContent = ''; updateLoginForm(); } });
  $('#add-friend-form').addEventListener('submit', submitAddFriend);
  $('#friend-search-input').addEventListener('input', onSearchInput);
  $('#friend-search-input').addEventListener('keydown', onSearchKey);
  $('#friend-search-results').addEventListener('scroll', onResultsScroll, { passive: true });
  // Tapping the box opens the list (everyone, or the matches for what's already typed); leaving
  // it closes the list. Pressing on the list doesn't take you out of the box.
  $('#friend-search-input').addEventListener('focus', onSearchInput);
  $('#friend-search-input').addEventListener('blur', hideSearch);
  $('#friend-search-results').addEventListener('mousedown', (e) => e.preventDefault());
  $('#avatar-picker').addEventListener('keydown', pickerKeys(() => me?.avatar, chooseAvatar, () => me?.username));
  $('#dm-form').addEventListener('submit', submitDm);
  $('#dm-input').addEventListener('input', (e) => { sizeTyped(e.target); sendTyping(Boolean(e.target.value.trim())); });
  $('#dm-input').addEventListener('blur', () => sendTyping(false));
  $('#dm-back').addEventListener('click', () => showScreen('friends'));
  $('#profile-back').addEventListener('click', leaveProfile);
  $('#bio-edit').addEventListener('click', openBioEditor);
  $('#bio-cancel').addEventListener('click', closeBioEditor);
  $('#bio-form').addEventListener('submit', submitBio);
  $('#bio-input').addEventListener('input', updateBioCount);
  $('#bio-input').addEventListener('keydown', (e) => { if (e.key === 'Escape') closeBioEditor(); });
  $('#dm-remove').addEventListener('click', removeDmFriend);
  $('#dm-block').addEventListener('click', blockDmFriend);
  $('#export-data').addEventListener('click', downloadData);
  $('#notify-toggle').addEventListener('click', toggleNotifications);
  $('#notify-test').addEventListener('click', testNotification);
  $('#logout-all').addEventListener('click', logOutEverywhere);
  $('#login-form').password.addEventListener('input', updatePasswordFeedback);
  $('#login-form').username.addEventListener('input', () => {
    updatePasswordFeedback();
    if (loginMode() === 'register') renderSignupPicker(); // the letter pictures show your first letter
  });
  $('#signup-avatar-picker').addEventListener('keydown', pickerKeys(() => signupAvatar, pickSignupAvatar, () => $('#login-form').username.value));
  $('#dm-invite').addEventListener('click', () => dmWith && hooks.playFriend(dmWith));
  $('#password-form').addEventListener('submit', submitPassword);
  $('#signup-code-form').addEventListener('submit', submitSignupCode);
  $('#login-form').bio.addEventListener('input', updateSignupBioCount);
  $('#signup-code-back').addEventListener('click', () => { showSignupCode(false); $('#login-form').email.focus(); });
  $('#signup-code-resend').addEventListener('click', resendSignupCode);
  $('#go-forgot').addEventListener('click', openForgot);
  $('#forgot-form').addEventListener('submit', submitForgot);
  $('#forgot-back').addEventListener('click', () => openLogin());
  $('#reset-form').addEventListener('submit', submitReset);
  setUpShowPasswords($('#login-form'));
  setUpShowPasswords($('#reset-form'));
  $('#reset-form').password.addEventListener('input', updateResetFeedback);
  $('#reset-back').addEventListener('click', () => showResetStep(false));
  $('#reset-resend').addEventListener('click', resendReset);
  $('#email-form').addEventListener('submit', submitEmail);
  $('#email-code-form').addEventListener('submit', submitEmailCode);
  $('#email-code-back').addEventListener('click', resetEmailForms);
  $('#email-reminder-later').addEventListener('click', () => $('#email-reminder').close());
  $('#notify-ask-yes').addEventListener('click', answerNotifyAsk);
  $('#notify-ask-later').addEventListener('click', () => { setNotifyAskState('done'); $('#notify-ask').close(); });
  // Closed with Esc: same as "Not now". Put the buttons back for next time.
  $('#notify-ask').addEventListener('close', () => {
    if (notifyAskState() !== 'login') setNotifyAskState('done');
    $('#notify-ask-yes').hidden = false;
    $('#notify-ask-later').textContent = 'Not now';
  });
  $('#email-reminder-add').addEventListener('click', addEmailNow);
  $('#delete-form').addEventListener('submit', submitDelete);
  $('#admin-delete-form').addEventListener('submit', submitAdminDelete);
  $('#logout').addEventListener('click', logOut);
  $('#history-more').addEventListener('click', () => loadHistory(true));
  updateLoginForm();

  // The iPad app reloads itself after a change of look, to recolour the bar at the top
  // (js/theme.js): come straight back to the screen you were on (Settings, your account or
  // Friends; a game comes back by itself, and anything else starts at home).
  let reopen = null;
  try { reopen = sessionStorage.getItem('utt-reopen'); sessionStorage.removeItem('utt-reopen'); } catch {}

  // Signed in on this device before? Check the token is still good.
  const saved = loadAuth();
  if (!saved?.token) { askForNotifications(); return renderNav(); }
  token = saved.token;
  api.setAuthToken(token);
  me = saved.username ? { username: saved.username, avatar: saved.avatar, rating: '…', games: 0, wins: 0, losses: 0, draws: 0 } : null;
  renderNav();
  // (Once the rest of the start-up has run: it puts the home screen up first.)
  if (['settings', 'account', 'friends'].includes(reopen) && signedIn()) {
    queueMicrotask(() => {
      if (!signedIn()) return;
      if (reopen === 'settings') openSettings();
      else $(reopen === 'account' ? '#go-account' : '#go-friends').click();
    });
  }
  try {
    const { user: u, email } = await api.getMe();
    signedInAs(saved.token, u, email);
    if (screen === 'settings') { renderEmail(); renderNotifications(); }
  } catch (err) {
    if (err.status === 401) signOutLocally();
    else if (me) connectLive(); // offline for now: keep the sign-in and keep trying
  }
}
