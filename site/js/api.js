// Talking to the game server (server/). A few plain requests (start, join, leave, look a game up,
// the lobby once), and live connections: a WebSocket per game for moves, chat and updates, and
// one for the lobby.
import { SERVER_URL } from './config.js?v=2';

export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// The signed-in player's token (see social.js), sent with every request while it's set.
let authToken = null;
export function setAuthToken(token) { authToken = token || null; }

async function request(method, path, body) {
  let res;
  const headers = body ? { 'Content-Type': 'application/json' } : {};
  if (authToken) headers.Authorization = `Bearer ${authToken}`;
  try {
    res = await fetch(SERVER_URL + path, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
      cache: 'no-store',
    });
  } catch {
    throw new ApiError(0, "Can't reach the game server. Check your connection.");
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, data.error || `Request failed (${res.status})`);
  return data;
}

// A random id this browser keeps (never tied to you), sent when starting and joining games so the
// server can stop you joining your own game from the same device.
function deviceId() {
  try {
    let id = localStorage.getItem('utt-device');
    if (!/^[0-9a-f]{32}$/.test(id || '')) {
      id = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
      localStorage.setItem('utt-device', id);
    }
    return id;
  } catch {
    return undefined;
  }
}

// options: { open, side: 'X' | 'O' | 'random', watchable, rated, friend } (friend: a friend's username to
// invite, signed in only). You never name the opponent: they name themselves when they join.
export const createGame = (hostName, options = {}) => request('POST', '/games', { hostName, ...options, device: deviceId() });
// Who's playing and the game's options (never the chat).
export const getGame = (code) => request('GET', `/games/${code}`);
// name: only when you're not logged in (logged in, you always play under your username).
export const joinGame = (code, name) => request('POST', `/games/${code}/join`, { name, device: deviceId() });
// Appearance ('light' | 'dark' | 'system'), saved to the account for all my devices.
export const setTheme = (theme) => request('POST', '/me/theme', { theme });
// Signed in: carry on one of my games that was started or joined on another device.
export const resumeGame = (code) => request('POST', `/games/${code}/resume`, {});
// A player's public profile (404 if there's no such username).
export const getProfile = (username) => request('GET', `/users/${encodeURIComponent(username)}`);
export const deleteGame = (code, token) => request('DELETE', `/games/${code}`, { token });

// ---------- accounts (optional: username and password, no email) ----------

// Creating an account: signupCode emails a code to the recovery email, then register makes the
// account with that code.
export const signupCode = (username, password, email) => request('POST', '/auth/signup-code', { username, password, email });
export const register = (username, password, email, code, avatar) => request('POST', '/auth/register', { username, password, email, code, avatar });
// Forgot your username or password: login is a username or an email.
export const resetCode = (login) => request('POST', '/auth/reset-code', { login });
export const resetPassword = (login, code, password) => request('POST', '/auth/reset', { login, code, password });
// Adding or changing the recovery email (signed in).
export const emailCode = (password, email) => request('POST', '/me/email/code', { password, email });
export const confirmEmail = (code) => request('POST', '/me/email', { code });
export const login = (username, password) => request('POST', '/auth/login', { username, password });
export const logout = () => request('POST', '/auth/logout', {});
export const getMe = () => request('GET', '/me');
export const getPushKey = () => request('GET', '/push/key');
export const subscribePush = (subscription) => request('POST', '/me/push', { subscription });
export const unsubscribePush = (endpoint) => request('DELETE', '/me/push', { endpoint });
export const testPush = () => request('POST', '/me/push/test', {});
export const logoutEverywhere = () => request('POST', '/auth/logout-all', {});
export const exportData = () => request('GET', '/me/export');
export const blockUser = (username) => request('POST', '/blocks', { username });
export const unblockUser = (username) => request('DELETE', `/blocks/${encodeURIComponent(username)}`);
// An empty query lists every player A to Z, a page at a time (after: the last username so far).
export const searchUsers = (query, after = '') => request('GET', `/users?search=${encodeURIComponent(query)}${after ? `&after=${encodeURIComponent(after)}` : ''}`);
export const setAvatar = (avatar) => request('POST', '/me/avatar', { avatar });
export const setBio = (bio) => request('POST', '/me/bio', { bio });
export const getHistory = (before) => request('GET', `/me/games${before ? `?before=${before}` : ''}`);
export const getHistoryGame = (id) => request('GET', `/me/games/${id}`);
export const changePassword = (oldPassword, newPassword) => request('POST', '/me/password', { oldPassword, newPassword });
export const deleteAccount = (password) => request('DELETE', '/me', { password });
// Admin (the site's creator only): delete another player's account. password: the creator's own.
// reason 'username': the username is inappropriate (nobody can use it again, and they're emailed why).
export const adminDeleteAccount = (username, password, reason) => request('DELETE', `/users/${encodeURIComponent(username)}`, { password, reason });
export const leaderboard = () => request('GET', '/leaderboard');
export const getFriends = () => request('GET', '/friends');
export const addFriend = (username) => request('POST', '/friends', { username });
export const removeFriend = (username) => request('DELETE', `/friends/${encodeURIComponent(username)}`);
export const getMessages = (username, before) =>
  request('GET', `/messages/${encodeURIComponent(username)}${before ? `?before=${before}` : ''}`);
// replyTo: the message (id) this one answers, if it's a reply.
export const sendMessage = (username, text, replyTo) => request('POST', `/messages/${encodeURIComponent(username)}`, { text, ...(replyTo ? { replyTo } : {}) });
// upTo: the id of the newest message on screen.
export const markRead = (username, upTo) => request('POST', `/messages/${encodeURIComponent(username)}/read`, { upTo });
// React to a message (its id) with one of REACTIONS in rules.js, or take my reaction off with ''.
export const reactToMessage = (username, id, emoji) => request('POST', `/messages/${encodeURIComponent(username)}/react`, { id, emoji });
// Change what one of my messages says, or take it back (the limits are in rules.js).
export const editMessage = (username, id, text) => request('POST', `/messages/${encodeURIComponent(username)}/edit`, { id, text });
export const unsendMessage = (username, id) => request('POST', `/messages/${encodeURIComponent(username)}/unsend`, { id });
// Turn down a friend's game invitation (the invitation message's id).
export const rejectInvite = (username, id) => request('POST', `/messages/${encodeURIComponent(username)}/reject`, { id });

// ---------- live connections ----------

export const GONE = 4404;       // the game no longer exists
export const FORBIDDEN = 4403;  // not a player, or a private game
export const SIGNED_OUT = 4401; // the sign-in token is no longer valid

const PING_MS = 25 * 1000;      // keeps the connection from being dropped as idle
const REPLY_TIMEOUT_MS = 10 * 1000;

// Every open connection tells the server whether this page is being looked at. A page that's open
// but hidden (another tab, the app in the background, a locked phone) can stay connected for a
// while, and without this the server would think you're watching and skip your notifications.
const openSockets = new Set();
const visible = () => document.visibilityState === 'visible';
function tellPresence(ws, isVisible = visible()) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'presence', visible: isVisible }));
}
document.addEventListener('visibilitychange', () => { for (const ws of openSockets) tellPresence(ws); });
// Closing the app or leaving the page: hidden, whatever the visibility says.
window.addEventListener('pagehide', () => { for (const ws of openSockets) tellPresence(ws, false); });

// A WebSocket that reconnects by itself. `handlers`:
//   message(data)          every message from the server (replies to send() are handled here)
//   status('live' | 'connecting')
//   closed(code, reason)   the server ended it for good (GONE / FORBIDDEN): no more reconnecting
// -> { send(request) -> Promise<reply>, notify(message), close(), reconnectNow() }
// `target`: a path, or { path, token } for a connection that needs a token. The token goes in the
// WebSocket sub-protocol header ("utt.token.<token>"), never in the URL, so it can't end up in a
// log or the browser history.
export function connect(target, handlers) {
  const { path, token } = typeof target === 'string' ? { path: target, token: null } : target;
  const url = SERVER_URL.replace(/^http/, 'ws') + path;
  const protocols = token ? [SOCKET_PROTOCOL, `utt.token.${token}`] : [SOCKET_PROTOCOL];
  let ws = null;
  let stopped = false;
  let retryTimer = null;
  let pingTimer = null;
  let attempt = 0;
  let nextId = 0;
  const waiting = new Map(); // request id -> { resolve, reject, timer }

  function open() {
    if (stopped) return;
    clearTimeout(retryTimer);
    handlers.status?.('connecting');
    ws = new WebSocket(url, protocols);
    const socket = ws;
    ws.onopen = () => {
      attempt = 0;
      openSockets.add(socket);
      tellPresence(socket);
      handlers.status?.('live');
      clearInterval(pingTimer);
      pingTimer = setInterval(() => { if (ws.readyState === WebSocket.OPEN) ws.send('ping'); }, PING_MS);
    };
    ws.onmessage = (e) => {
      if (e.data === 'pong') return;
      let data;
      try { data = JSON.parse(e.data); } catch { return; }
      if (data.type === 'reply') {
        const w = waiting.get(data.id);
        if (!w) return;
        waiting.delete(data.id);
        clearTimeout(w.timer);
        if (data.error) w.reject(new ApiError(data.status || 400, data.error));
        else w.resolve(data);
        return;
      }
      handlers.message?.(data);
    };
    ws.onclose = (e) => {
      openSockets.delete(socket);
      clearInterval(pingTimer);
      failWaiting("Lost the connection. Reconnecting…");
      if (stopped) return;
      if (e.code === GONE || e.code === FORBIDDEN || e.code === SIGNED_OUT) {
        stopped = true;
        handlers.closed?.(e.code, e.reason);
        return;
      }
      // Try again soon, waiting a little longer each time (up to 15 s).
      handlers.status?.('connecting');
      const delay = Math.min(15000, 500 * 2 ** attempt++) + Math.random() * 300;
      retryTimer = setTimeout(open, document.hidden ? Math.max(delay, 5000) : delay);
    };
  }

  function failWaiting(message) {
    for (const [, w] of waiting) {
      clearTimeout(w.timer);
      w.reject(new ApiError(0, message));
    }
    waiting.clear();
  }

  open();

  return {
    send(req) {
      return new Promise((resolve, reject) => {
        if (!ws || ws.readyState !== WebSocket.OPEN) {
          reject(new ApiError(0, 'Not connected right now. Reconnecting…'));
          return;
        }
        const id = ++nextId;
        const timer = setTimeout(() => {
          waiting.delete(id);
          reject(new ApiError(0, 'The server took too long to answer. Try again.'));
        }, REPLY_TIMEOUT_MS);
        waiting.set(id, { resolve, reject, timer });
        ws.send(JSON.stringify({ ...req, id }));
      });
    },
    // A message that needs no answer ("typing…"): sent if connected right now, else dropped.
    notify(message) {
      if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
    },
    close() {
      stopped = true;
      clearTimeout(retryTimer);
      clearInterval(pingTimer);
      failWaiting('Closed');
      if (ws && ws.readyState <= WebSocket.OPEN) ws.close(1000, 'Bye');
    },
    // Coming back to the tab: don't wait out the back-off.
    reconnectNow() {
      if (stopped || (ws && ws.readyState <= WebSocket.OPEN)) return;
      attempt = 0;
      open();
    },
  };
}

const SOCKET_PROTOCOL = 'utt.v1';
export const playerPath = (code, token) => ({ path: `/games/${code}/live`, token });
export const spectatorPath = (code) => `/games/${code}/live?watch=1`;
export const LOBBY_PATH = '/lobby/live';
export const mePath = (token) => ({ path: '/me/live', token });
