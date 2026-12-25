// Game server for Ultimate Tic Tac Toe, on Cloudflare.
//
// Replaces the relay in worker/, which stored every game and chat as branches in the public
// GitHub repo. Here nothing goes to GitHub: each game lives in its own Durable Object (a small
// piece of private storage on Cloudflare with its own code), and is deleted when it's over.
//
// Pages get updates over a WebSocket instead of checking every couple of seconds. A move or a
// chat message goes up the socket, and the game object pushes the new board or chat straight
// out to everyone connected. Idle sockets cost nothing: the object "hibernates" between messages.
//
// Two kinds of object:
//   Game    one per game, named by its 6-digit code: the board, the chat (players only), the
//           players' secret tokens, and the open sockets (players and spectators).
//   Lobby   just one: the games listed in the lobby, pushed live to anyone looking at it.
//   Accounts just one (see accounts.js): usernames and passwords, ratings, friends, messages.
//   Guard    just one (see guard.js): per-address rate limits for game codes, new games and sockets.
//
// Accounts are optional. A player who is signed in sends `Authorization: Bearer <token>` and plays
// under their username; a game where both players are signed in is rated.
//
// HTTP routes (each answers JSON):
//   POST   /games              { hostName, open, side, watchable, rated, device }  -> { code, token, role, state }
//                               The host never names the opponent: whoever joins does (a logged-in player
//                               plays under their username, anyone else types a name when joining).
//                               rated: true makes it rated (both players must be signed in: players
//                               who aren't can't join it); anything else is a friendly, unrated game
//   GET    /games/:code                                -> { state }   (who's playing, options; never the chat)
//   POST   /games/:code/join   { name, device }        -> { token, role, state }
//                               name: required from a player who isn't logged in (a logged-in player
//                               always plays under their username, and anything sent is ignored). device: a random id the page keeps, so a
//                               game can't be joined from the device that started it (playing yourself)
//   POST   /games/:code/resume (signed in)            -> { token, role, state }   a player's own game on another
//                               device: the account playing it gets a new token for this device (the
//                               old devices keep theirs)
//   DELETE /games/:code        { token }               -> { deleted: true }   (a player leaving: a forfeit if both are in)
//   GET    /lobby                                      -> { open: [...], live: [...] }
//   POST   /games  with { friend: username } (signed in)   a private game only that friend can join;
//                                                     they get an invitation message
// Accounts (see accounts.js):
//   POST   /auth/signup-code { username, password, email }  -> { sent }  (emails a code to prove the email)
//   POST   /auth/register  { username, password, email, code, avatar }  -> { token, user, email }  (email optional: none means no code)
//   POST   /auth/login     { username, password }  -> { token, user, email }
//   POST   /auth/reset-code { login }               -> { sent }   (login: username or email; same answer
//                                                   whether or not that account exists)
//   POST   /auth/reset     { login, code, password } -> { token, user, email }  (new password; every
//                                                   other device is logged out)
//   POST   /auth/logout                            -> { ok }
//   POST   /auth/logout-all                        -> { ok }        (every device, this one too)
//   GET    /me/export                              -> { export }    (everything stored about me)
//   GET    /me                                     -> { user, email }   (email: only ever sent to its owner)
//   POST   /me/email/code  { password, email }     -> { sent }  (a code to the new recovery email)
//   POST   /me/email       { code }                -> { email }
//   GET    /me/games?before=<id>                   -> { games, hasMore }   (my game history, newest first)
//   GET    /me/games/:id                           -> { game }             (one game, with its moves)
//   POST   /me/password    { oldPassword, newPassword }
//   DELETE /me             { password }            -> { deleted }
//   GET    /users/:name                            -> { user }      (rating, record, avatar, bio)
//   GET    /users?search=<start of a username>     -> { users }     (signed in: for adding friends)
//   GET    /users?search=&after=<username>         -> { users, more } every player A to Z, a page at a time
//   POST   /me/avatar      { avatar }              -> { user }      (one of site/js/avatars.js)
//   POST   /me/bio         { bio }                 -> { user }      (up to 100 characters; '' removes it)
//   POST   /me/theme       { theme }               -> { theme }     ('light' | 'dark' | 'system': on all my devices)
//   GET    /leaderboard                            -> { users }
//   GET    /friends                                -> { friends, incoming, outgoing }
//   POST   /friends        { username }            ask, or accept their request
//   DELETE /friends/:name                          remove, decline or cancel
//   GET    /push/key                               -> { key }       (public key for notifications)
//   POST   /me/push        { subscription }        this device wants notifications
//   DELETE /me/push        { endpoint }            ...and no longer does
//   POST   /me/push/test                           -> { results: [{ service, result, status, reason }] }
//                                                   (a test notification to each of my devices)
//   POST   /blocks         { username }            block a player
//   DELETE /blocks/:name                           unblock
//   GET    /messages/:name?before=<id>             -> { messages, hasMore }
//   POST   /messages/:name { text, replyTo }       -> { message }  replyTo: the message (id) it answers, if it's a reply
//   POST   /messages/:name/read { upTo }           I've read their messages, up to the one with this id
//   POST   /messages/:name/react { id, emoji }    -> { message }  react to a message (emoji: one of
//                                                   REACTIONS in site/js/rules.js, or '' to take it off)
//   POST   /messages/:name/edit { id, text }       -> { message }  change my message (within 15 minutes, 5 times
//                                                   at most; both players can see what it said before)
//   POST   /messages/:name/unsend { id }           -> { message }  take my message back (within 2 minutes)
//   POST   /messages/:name/reject { id }           turn down their game invitation (message id): the
//                                                   game is closed, and its host's page says so
// WebSockets (tokens go in the Sec-WebSocket-Protocol header as "utt.v1, utt.token.<token>", never in
// the URL; older pages' ?token= still works):
//   /games/:code/live                 a player (game token). Gets { type: 'sync', state, chat, spectators } on connecting, then
//                                     'state', 'chat' and 'spectators' messages. Sends
//                                     { id, type: 'move', board, cell }, { id, type: 'chat', text, replyTo } (replyTo: the message it answers, if any),
//                                     { id, type: 'react', chatId, emoji } (emoji '' takes my reaction off),
//                                     { id, type: 'edit', chatId, text }, { id, type: 'unsend', chatId } (my own messages) and
//                                     { id, type: 'draw', action: 'offer' | 'accept' | 'decline' }, and gets
//                                     { type: 'reply', id, ok: true, ... } or { type: 'reply', id, error, status } back.
//                                     Every page also sends { type: 'presence', visible } (no reply) when it's
//                                     shown or hidden, so "your turn", chat and joins are notifications when nobody's looking.
//                                     Also { type: 'typing', typing } (no reply) while typing in the chat: the other
//                                     player gets { type: 'typing', from, typing }.
//                                     And { type: 'seen', chatId, read: true } (no reply) once chat messages up to chatId are
//                                     on screen. Both players get { type: 'receipts', receipts } whenever that changes, and in
//                                     the sync: receipts is { X?, O? }, each { read, readAt }, the last message (id) that
//                                     player has read, and when.
//                                     The sync also has presence: { X, O }, each 'online' (looking at the game),
//                                     'away' (open but hidden) or 'offline' (not open), and { type: 'presence', presence }
//                                     comes whenever that changes.
//   /games/:code/live?watch=1         a spectator (watchable games only): the same, without the chat.
//   /lobby/live                       { type: 'lobby', open, live } now and whenever it changes.
//   /me/live                          (sign-in token) friends, messages and my rating, pushed live.
//   The text 'ping' gets 'pong' back without waking anything up (keeps the connection alive).
//   A game that no longer exists closes the socket with code 4404; not allowed, 4403.
//
// When is a game deleted?
//   - it ends (a win, a draw, or a player leaving a game in progress): FINISHED_KEEP_MS later,
//     so the other player and any spectators see how it ended
//   - nobody joined: once the host has been gone (no open page) for OPEN_GAME_TTL_MS, or at once
//     if the host leaves
//   - abandoned: when no player has had the page open and nothing happened for IDLE_TTL_MS
// Deleting removes everything the object stored: board, moves, chat, tokens.
//
// Security
//   - Request bodies over 16 KB are refused; every JSON field is type- and length-checked.
//   - Responses carry no-store caching, nosniff, no-referrer and a deny-everything CSP.
//   - Only our own site's origins may use the API or open sockets (CORS and an Origin check).
//   - Per-address limits (guard.js) on code lookups, joins, new games, sockets and public reads;
//     per-account and per-address limits on logins, sign-ups, requests and messages (accounts.js).
//   - Players' game tokens and sign-in tokens are random 192-bit values, stored only as hashes.

import { DurableObject } from 'cloudflare:workers';
import { newBoardState, applyMove } from '../../site/js/game.js';
import { isReaction, whyNoEdit, whyNoUnsend } from '../../site/js/rules.js';
import { Accounts, socketToken, upgradeResponse, lookingAt, cleanText } from './accounts.js';
import { Guard } from './guard.js';
import { stakes as eloStakes } from './rating.js';

export { Accounts, Guard };

const MAX_BODY_BYTES = 16 * 1024;
const MAX_SOCKET_MESSAGE = 2048;      // a move, a chat line or a draw answer is far smaller
const MIN_RATED_MOVES = 4;            // a game left or drawn by agreement before this isn't rated

const MAX_DEVICE_TOKENS = 8;          // other devices a signed-in player has opened their game on (resume)
const FINISHED_KEEP_MS = 30 * 1000;
const OPEN_GAME_TTL_MS = 30 * 60 * 1000;
const IDLE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_NAME_LENGTH = 20;
const MAX_CHAT_LENGTH = 500;
const MAX_CHAT_MESSAGES = 100;
const CHAT_BURST = 5;                 // at most this many messages...
const CHAT_BURST_MS = 5 * 1000;       // ...per this long, per player
const REACT_BURST = 10;               // reactions (and, counted apart, edits and unsends) per player in that time
const TYPING_BURST = 20;              // "typing…" signals per player...
const TYPING_BURST_MS = 10 * 1000;    // ...per this long
const PRESENCE_CHECK_MS = 60 * 1000;  // while a player is looking at the game, how often "online" is checked again
const GONE = 4404;                    // socket close codes
const FORBIDDEN = 4403;

// ---------- the Worker: HTTP routes, and handing sockets to the right object ----------

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin') || '';
    const cors = corsHeaders(origin, env, url);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: { ...cors, ...SECURITY_HEADERS } });

    const parts = url.pathname.split('/').filter(Boolean);
    const ip = request.headers.get('CF-Connecting-IP') || 'local';
    const isSocket = (request.headers.get('Upgrade') || '').toLowerCase() === 'websocket';
    if (isSocket) {
      // Browsers always send Origin on a WebSocket; only our own site may connect.
      if (!originAllowed(origin, env, url)) return new Response('Origin not allowed', { status: 403, headers: SECURITY_HEADERS });
      if (!(await guard(env).hit('socket', ip))) return new Response('Too many connections', { status: 429, headers: SECURITY_HEADERS });
      if (parts.length === 2 && parts[0] === 'lobby' && parts[1] === 'live') return lobby(env).fetch(request);
      if (parts.length === 2 && parts[0] === 'me' && parts[1] === 'live') return accounts(env).fetch(request);
      if (parts.length === 3 && parts[0] === 'games' && /^\d{6}$/.test(parts[1]) && parts[2] === 'live') {
        return game(env, parts[1]).fetch(request);
      }
      return new Response('Not found', { status: 404, headers: SECURITY_HEADERS });
    }

    // Requests from other websites get no CORS headers, so browsers won't let those pages read
    // the answers; and anything bigger than a few kilobytes is refused before it's read.
    const length = Number(request.headers.get('Content-Length') || 0);
    if (length > MAX_BODY_BYTES) return json(fail(413, 'Request too large'), 413, cors);

    try {
      const result = await route(request, url, parts, env, ip);
      return json(result, result.error ? result.status || 400 : 200, cors);
    } catch (err) {
      console.error(err);
      return json({ error: 'Server error' }, 500, cors);
    }
  },
};

async function route(request, url, parts, env, ip) {
  const method = request.method;
  if (parts.length === 1 && parts[0] === 'lobby' && method === 'GET') {
    if (!(await guard(env).hit('public', ip))) return tooMany();
    return lobby(env).list();
  }
  if (['auth', 'me', 'users', 'leaderboard', 'friends', 'messages', 'blocks', 'push'].includes(parts[0])) {
    return accountRoute(request, url, parts, env, ip);
  }
  if (parts[0] !== 'games') return fail(404, 'Not found');

  // Signed in? Then the player plays under their username.
  const token = bearer(request);
  let user = null;
  if (token) {
    user = await accounts(env).whoIs(token);
    if (!user) return fail(401, 'Please sign in again');
  }

  if (parts.length === 1 && method === 'POST') {
    if (!(await guard(env).hit('game-create', ip))) return tooMany();
    const body = await readJson(request);
    // A game for one friend: only they can join, and they get an invitation.
    let friend = null;
    if (typeof body.friend === 'string' && body.friend) {
      if (!user) return fail(401, 'Sign in to invite a friend');
      if (!(await accounts(env).areFriends(user.username, body.friend))) return fail(403, 'You can only invite friends');
      friend = (await accounts(env).profile(body.friend)).user;
      if (!friend) return fail(404, 'No player with that username');
    }
    // Pick a code nobody is using. create() refuses if that game already exists.
    for (let attempt = 0; attempt < 8; attempt++) {
      const code = String(100000 + randomInt(900000));
      const result = await game(env, code).create(code, body, user, friend);
      if (!result) continue;
      if (friend && !result.error) {
        // What the friend sees on the invitation before accepting: their side, rated, spectators.
        const settings = {
          side: result.state.sidePending ? 'random' : otherRole(result.state.host),
          rated: result.state.rated,
          watchable: result.state.watchable,
        };
        const sent = await accounts(env).invite(user.username, friend.username, code, settings);
        if (sent.error) {
          await game(env, code).leave(result.token);
          return sent;
        }
        // The game keeps the invitation's id, to tell it when the friend joins and how it ended.
        await game(env, code).linkInvite(sent.message.id);
      }
      return result;
    }
    return fail(503, 'Could not find a free game code, try again');
  }

  const code = parts[1];
  if (!/^\d{6}$/.test(code || '')) return fail(400, 'Game codes are 6 digits');
  // Looking games up by code is limited per address, so nobody can try codes until they find
  // someone's private game.
  if (method === 'GET' || (parts.length === 3 && (parts[2] === 'join' || parts[2] === 'resume'))) {
    if (!(await guard(env).hit('game-lookup', ip))) return tooMany();
  }
  const stub = game(env, code);
  if (parts.length === 2 && request.method === 'GET') return stub.info();
  if (parts.length === 2 && request.method === 'DELETE') return stub.leave((await readJson(request)).token);
  if (parts.length === 3 && parts[2] === 'join' && request.method === 'POST') {
    const body = await readJson(request);
    return stub.join(body.name, user, body.device);
  }
  if (parts.length === 3 && parts[2] === 'resume' && request.method === 'POST') {
    if (!user) return fail(401, 'Log in to open your game here');
    const result = await stub.resume(user);
    // Gone (or not theirs after all): take it off the list of games their devices pick up.
    if (result.error) await accounts(env).stoppedPlaying(code, user.username);
    return result;
  }
  return fail(404, 'Not found');
}

async function accountRoute(request, url, parts, env, ip) {
  const a = accounts(env);
  const method = request.method;
  const token = bearer(request);
  const [first, second, third] = parts;
  let name = '';
  try { name = second ? decodeURIComponent(second) : ''; } catch { return fail(400, 'Bad name'); }
  if (name.length > 40) return fail(400, 'Bad name');
  // Public reads: limited per address.
  if ((first === 'users' && parts.length === 2) || first === 'leaderboard' || first === 'push') {
    if (!(await guard(env).hit('public', ip))) return tooMany();
  }

  if (first === 'auth' && method === 'POST' && parts.length === 2) {
    const body = await readJson(request);
    if (second === 'signup-code') return a.signupCode(body.username, body.password, body.email, ip);
    if (second === 'register') return a.register(body.username, body.password, ip, body.avatar, body.email, body.code);
    if (second === 'reset-code') return a.resetCode(body.login, ip);
    if (second === 'reset') return a.resetPassword(body.login, body.code, body.password, ip);
    if (second === 'login') return a.login(body.username, body.password, ip);
    if (second === 'logout') return a.logout(token);
    if (second === 'logout-all') return a.logoutEverywhere(token);
  }
  if (first === 'me' && second === 'export' && method === 'GET' && parts.length === 2) return a.exportData(token);
  if (first === 'push' && second === 'key' && method === 'GET' && parts.length === 2) return a.pushKey();
  if (first === 'me' && second === 'push' && third === 'test' && parts.length === 3 && method === 'POST') return a.testPush(token);
  if (first === 'me' && second === 'push' && parts.length === 2) {
    if (method === 'POST') return a.subscribePush(token, (await readJson(request)).subscription);
    if (method === 'DELETE') return a.unsubscribePush(token, (await readJson(request)).endpoint);
  }
  if (first === 'blocks') {
    if (parts.length === 1 && method === 'POST') return a.block(token, (await readJson(request)).username);
    if (parts.length === 2 && method === 'DELETE') return a.unblock(token, name);
  }
  if (first === 'me' && parts.length === 1) {
    if (method === 'GET') return a.me(token);
    if (method === 'DELETE') return a.deleteAccount(token, (await readJson(request)).password);
  }
  if (first === 'me' && second === 'games' && method === 'GET') {
    if (parts.length === 2) return a.history(token, url.searchParams.get('before'));
    if (parts.length === 3) return a.historyGame(token, third);
  }
  if (first === 'me' && second === 'email' && method === 'POST') {
    const body = await readJson(request);
    if (parts.length === 3 && third === 'code') return a.emailCode(token, body.password, body.email);
    if (parts.length === 2) return a.confirmEmail(token, body.code, ip);
  }
  if (first === 'me' && second === 'password' && method === 'POST' && parts.length === 2) {
    const body = await readJson(request);
    return a.changePassword(token, body.oldPassword, body.newPassword);
  }
  if (first === 'users' && parts.length === 2 && method === 'GET') return a.profile(name, token);
  // Admin (the site's creator only, checked in accounts.js): delete another player's account.
  if (first === 'users' && parts.length === 2 && method === 'DELETE') {
    const body = await readJson(request);
    return a.adminDeleteAccount(token, body.password, name, body.reason);
  }
  if (first === 'users' && parts.length === 1 && method === 'GET') return a.search(token, String(url.searchParams.get('search') || '').slice(0, 40), String(url.searchParams.get('after') || '').slice(0, 40));
  if (first === 'me' && second === 'avatar' && method === 'POST' && parts.length === 2) return a.setAvatar(token, (await readJson(request)).avatar);
  if (first === 'me' && second === 'bio' && method === 'POST' && parts.length === 2) return a.setBio(token, (await readJson(request)).bio);
  if (first === 'me' && second === 'theme' && method === 'POST' && parts.length === 2) return a.setTheme(token, (await readJson(request)).theme);
  if (first === 'leaderboard' && parts.length === 1 && method === 'GET') return a.leaderboard();
  if (first === 'friends') {
    if (parts.length === 1 && method === 'GET') return a.friends(token);
    if (parts.length === 1 && method === 'POST') return a.addFriend(token, (await readJson(request)).username);
    if (parts.length === 2 && method === 'DELETE') return a.removeFriend(token, name);
  }
  if (first === 'messages' && second) {
    if (parts.length === 2 && method === 'GET') return a.messages(token, name, url.searchParams.get('before'));
    if (parts.length === 2 && method === 'POST') {
      const body = await readJson(request);
      return a.sendMessage(token, name, body.text, body.replyTo);
    }
    if (parts.length === 3 && third === 'read' && method === 'POST') return a.markRead(token, name, (await readJson(request)).upTo);
    if (parts.length === 3 && third === 'react' && method === 'POST') {
      const body = await readJson(request);
      return a.react(token, name, body.id, body.emoji);
    }
    if (parts.length === 3 && third === 'edit' && method === 'POST') {
      const body = await readJson(request);
      return a.editMessage(token, name, body.id, body.text);
    }
    if (parts.length === 3 && third === 'unsend' && method === 'POST') return a.unsendMessage(token, name, (await readJson(request)).id);
    if (parts.length === 3 && third === 'reject' && method === 'POST') {
      const result = await a.rejectInvite(token, name, (await readJson(request)).id);
      if (result.error) return result;
      await game(env, result.code).declined(result.by);
      return { message: result.message };
    }
  }
  return fail(404, 'Not found');
}

function bearer(request) {
  const m = /^Bearer\s+(\S+)$/i.exec(request.headers.get('Authorization') || '');
  return m ? m[1] : null;
}

const game = (env, code) => env.GAMES.get(env.GAMES.idFromName(code));
const lobby = (env) => env.LOBBY.get(env.LOBBY.idFromName('lobby'));
const accounts = (env) => env.ACCOUNTS.get(env.ACCOUNTS.idFromName('accounts'));
const guard = (env) => env.GUARD.get(env.GUARD.idFromName('guard'));
const tooMany = () => fail(429, 'Too many requests. Wait a few minutes and try again.');

// ---------- one game ----------

export class Game extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.game = null;   // the stored game (see create()), or null if there is none
    this.chat = [];
    this.receipts = {}; // role -> { read, readAt }: how far each player has read in the chat (see seen())
    this.lobbyKey = undefined; // what we last told the lobby, so it isn't told the same thing twice
    this.recentChats = new Map(); // role -> times of that player's latest messages
    this.shownPresence = undefined; // what pages were last told about who's online (see presenceChanged)
    ctx.blockConcurrencyWhile(async () => {
      this.game = (await ctx.storage.get('game')) || null;
      this.chat = (await ctx.storage.get('chat')) || [];
      this.receipts = (await ctx.storage.get('receipts')) || {};
    });
    // Keep-alive pings are answered without waking this object up.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  // -> { code, token, role, state }, or null if this code is taken.
  // user: the host's account ({ username, rating }) if signed in. friend: the account this game is
  // reserved for, if it's an invitation to a friend.
  async create(code, body, user = null, friend = null) {
    if (this.game) return null;
    const open = !friend && body.open === true;
    const watchable = body.watchable === true;
    const ratedChoice = body.rated === true; // the host's setting (unrated unless they ask); rated only if both are signed in
    const hostName = user ? { name: user.username } : cleanName(body.hostName);
    if (hostName.error) return hostName;
    // Not logged in: you can't play under someone's username (with any capitals).
    if (!user) {
      const owner = await accounts(this.env).usernameOwner(hostName.name);
      if (owner) return fail(409, `${owner} is the username of a player with an account. Log in, or pick another name.`);
      if (await accounts(this.env).nameBanned(hostName.name)) return fail(400, "That name isn't allowed. Pick another one.");
    }
    // The opponent's seat has no name until someone joins: they name themselves (or play under
    // their username). An invitation to a friend is reserved for that friend's account.
    // Random sides: nothing is decided yet. The host waits in the X slot, and the coin is tossed
    // when the opponent joins (join() may swap them), so the joiner knows it's random.
    const sidePending = body.side === 'random';
    const host = body.side === 'O' ? 'O' : 'X';
    const guest = otherRole(host);

    const token = randomToken();
    const now = Date.now();
    const players = {};
    players[host] = { name: hostName.name, tokenHash: await sha256(token), user: user ? user.username : null, rating: user ? user.rating : null, avatar: user ? user.avatar : null, deviceHash: await deviceHash(body.device) };
    players[guest] = { name: null, tokenHash: null, user: null, rating: null, reservedFor: friend ? friend.username : null };
    this.game = {
      code,
      createdAt: new Date(now).toISOString(),
      updatedAt: new Date(now).toISOString(),
      host,
      open,
      watchable,
      ratedChoice,
      sidePending,
      players: { X: players.X, O: players.O },
      ...newBoardState(),
      lastActivity: now,
      hostSeenAt: now,
    };
    this.chat = [];
    this.receipts = {};
    await this.save();
    await this.afterChange();
    if (user) this.tellPlaying(user.username);
    // A logged-in player waiting in the lobby for anyone: their friends hear about it.
    if (open && user) {
      this.ctx.waitUntil(accounts(this.env).friendWaiting(user.username, code).catch((err) => console.error('lobby notification failed', err)));
    }
    return { code, token, role: host, state: publicState(this.game) };
  }

  async info() {
    if (!this.game) return fail(404, 'No game with that code');
    return { state: publicState(this.game) };
  }

  // A game for a friend: the invitation message it belongs to (accounts.js), told as it goes.
  async linkInvite(id) {
    if (!this.game) return;
    this.game.inviteId = id;
    await this.save();
    if (this.game.status !== 'active') return; // over already (recordResult missed the id): leave it
    if (this.game.players[otherRole(this.game.host)].tokenHash) this.tellInvite({ status: 'playing' }); // joined already
  }

  // The account's list of games it's playing (accounts.js), so all its devices have this one.
  tellPlaying(username) {
    this.ctx.waitUntil(accounts(this.env).nowPlaying(username, this.game.code).catch((err) => console.error('games list update failed', err)));
  }

  tellStopped(code) {
    this.ctx.waitUntil(accounts(this.env).stoppedPlaying(code).catch((err) => console.error('games list update failed', err)));
  }

  tellInvite(change) {
    const id = this.game?.inviteId;
    if (!id) return;
    this.ctx.waitUntil(accounts(this.env).inviteUpdate(id, change).catch((err) => console.error('invitation update failed', err)));
  }

  // The invited friend turned the invitation down: the host's page is told, then the game goes.
  async declined(username) {
    const g = this.game;
    if (!g || g.status !== 'active') return;
    const guest = g.players[otherRole(g.host)];
    if (guest.tokenHash || String(guest.reservedFor || '').toLowerCase() !== String(username).toLowerCase()) return;
    g.declined = true;
    this.broadcast({ type: 'state', state: publicState(g) });
    await this.purge();
  }

  // user: the joiner's account ({ username, rating }) if signed in. device: see the routes above.
  async join(name, user = null, device = null) {
    if (!this.game) return fail(404, 'No game with that code');
    const g = this.game;
    const role = otherRole(g.host);
    if (g.players[role].tokenHash) return fail(409, 'Someone already joined this game');
    if (g.status !== 'active') return fail(409, 'The game is over');
    const reserved = g.players[role].reservedFor;
    if (reserved && (!user || user.username.toLowerCase() !== reserved.toLowerCase())) {
      return fail(403, `This game is for ${reserved}. Sign in as ${reserved} to join.`);
    }
    // A rated game is only for players who are logged in.
    if (!user && hostWantsRated(g)) return fail(403, 'This is a rated game, so only players who are logged in can join. Log in to play it.');
    // You can't play yourself: not with the same account, and not from the device that started it.
    if (user && g.players[g.host].user && g.players[g.host].user.toLowerCase() === user.username.toLowerCase()) return fail(409, SELF_PLAY);
    const joinerDevice = await deviceHash(device);
    if (joinerDevice && joinerDevice === g.players[g.host].deviceHash) return fail(409, SELF_PLAY);
    // Two accounts: players who blocked each other can't play, and a pair's rated games per day
    // are limited (so nobody can farm rating off a friend or a second account).
    if (user && g.players[g.host].user) {
      const check = await accounts(this.env).pairCheck(g.players[g.host].user, user.username);
      if (check.blocked) return fail(403, "You can't join this game");
      if (g.players[role].tokenHash) return fail(409, 'Someone already joined this game'); // joined while we checked
      g.ratedCapped = check.ratedCapped;
    }
    if (user) {
      g.players[role].name = user.username;
      g.players[role].user = user.username;
      g.players[role].rating = user.rating;
      g.players[role].avatar = user.avatar;
    } else {
      // Not logged in: you name yourself, and it can't be someone's username.
      if (typeof name !== 'string' || !name.trim()) return fail(400, 'Enter your name to join');
      const clean = cleanName(name);
      if (clean.error) return clean;
      const owner = await accounts(this.env).usernameOwner(clean.name);
      if (owner) return fail(409, `${owner} is the username of a player with an account. Log in, or pick another name.`);
      if (await accounts(this.env).nameBanned(clean.name)) return fail(400, "That name isn't allowed. Pick another one.");
      if (g.players[role].tokenHash) return fail(409, 'Someone already joined this game'); // joined while we checked
      g.players[role].name = clean.name;
    }
    const token = randomToken();
    g.players[role].tokenHash = await sha256(token);
    // Random sides: toss the coin now that both are in.
    let joinedAs = role;
    if (g.sidePending) {
      g.sidePending = false;
      if (randomInt(2)) this.swapSides();
      joinedAs = otherRole(g.host);
    }
    // Both in: fix what a rated game's result does to each rating (shown during the game).
    if (isRated(g) && g.players.X.user && g.players.O.user) g.stakes = eloStakes(g.players.X.rating, g.players.O.rating);
    this.touch();
    await this.save();
    this.tellInvite({ status: 'playing' });
    if (user) this.tellPlaying(user.username);
    this.broadcast({ type: 'state', state: publicState(g) });
    await this.afterChange();
    // The host isn't looking at this game: tell them their invited friend accepted, or someone
    // joined (from the lobby, or with the game's code or link).
    const host = g.players[g.host];
    if (host.user && !this.looking(g.host)) {
      this.ctx.waitUntil(accounts(this.env).gameJoined(host.user, g.code, g.players[otherRole(g.host)].name,
        { invite: Boolean(reserved), yourTurn: g.turn === g.host }).catch((err) => console.error('join notification failed', err)));
    }
    return { token, role: joinedAs, state: publicState(g) };
  }

  // A signed-in player opening their game on another device (a phone and a computer, say): a new
  // token for this device. Each device keeps its own; up to MAX_DEVICE_TOKENS per player.
  async resume(user) {
    if (!this.game) return fail(404, 'This game has ended');
    const g = this.game;
    const role = ['X', 'O'].find((r) => g.players[r].tokenHash && g.players[r].user
      && g.players[r].user.toLowerCase() === String(user.username).toLowerCase());
    if (!role) return fail(403, "You aren't playing in this game");
    const token = randomToken();
    const p = g.players[role];
    p.moreTokens = [...(p.moreTokens || []), await sha256(token)].slice(-MAX_DEVICE_TOKENS);
    await this.save();
    this.tellPlaying(p.user); // (games from before the list existed get on it this way)
    return { token, role, state: publicState(g) };
  }

  // Random sides came out the other way: the host becomes O and the joiner X. Only possible before
  // any move. The host's open connections are closed so they reconnect, and are told their side.
  swapSides() {
    const g = this.game;
    const oldHost = g.host;
    [g.players.X, g.players.O] = [g.players.O, g.players.X];
    g.host = otherRole(oldHost);
    // Anything the host said while waiting moves to their new side.
    this.chat = this.chat.map((m) => ({
      ...m,
      from: otherRole(m.from),
      ...(m.reactions ? { reactions: Object.fromEntries(Object.entries(m.reactions).map(([r, e]) => [otherRole(r), e])) } : {}),
    }));
    for (const ws of this.ctx.getWebSockets(oldHost)) {
      try { ws.close(4000, 'Sides picked'); } catch {}
    }
  }

  // A player leaves. In a game both have joined that's a forfeit: the opponent wins, and
  // everything is deleted FINISHED_KEEP_MS later. Otherwise it's deleted now.
  async leave(token) {
    if (!this.game) return { deleted: true };
    const g = this.game;
    const role = await roleForToken(g, token);
    if (!role) return fail(403, 'Not a player in this game');
    if (g.status === 'active' && g.players.X.tokenHash && g.players.O.tokenHash) {
      g.status = 'finished';
      g.winner = otherRole(role);
      g.forfeitedBy = role;
      g.nextBoard = null;
      g.drawOffer = null;
      this.touch();
      await this.recordResult();
      await this.save();
      this.broadcast({ type: 'state', state: publicState(g) });
      await this.afterChange();
      return { deleted: true };
    }
    if (g.status === 'finished' && g.watchable) return { deleted: true }; // spectators still see the end; deleted shortly
    await this.purge();
    return { deleted: true };
  }

  // A WebSocket from the Worker: a player (?token=) or a spectator (?watch=1).
  async fetch(request) {
    const url = new URL(request.url);
    const [client, server] = Object.values(new WebSocketPair());
    if (!this.game) return refuse(request, client, server, GONE, 'No game with that code');
    const g = this.game;

    let tag;
    if (url.searchParams.get('watch')) {
      if (!g.watchable) return refuse(request, client, server, FORBIDDEN, 'This game is private');
      tag = 'watch';
    } else {
      tag = await roleForToken(g, socketToken(request));
      if (!tag) return refuse(request, client, server, FORBIDDEN, 'Not a player in this game');
    }

    this.ctx.acceptWebSocket(server, [tag]);
    server.serializeAttachment({ role: tag, since: Date.now() });
    const hello = { type: 'sync', state: publicState(g), spectators: this.spectatorCount(), presence: this.presence() };
    if (tag !== 'watch') {
      hello.chat = this.chat;
      hello.receipts = this.receipts;
      hello.now = Date.now(); // so a page whose clock is off still knows how old a message is
      hello.you = tag; // the side this player is on (with random sides, decided when both joined)
    }
    server.send(JSON.stringify(hello));

    if (tag === 'watch') this.broadcastSpectators();
    else if (tag === g.host) g.hostSeenAt = Date.now();
    this.presenceChanged();
    await this.afterChange();
    return upgradeResponse(request, client);
  }

  async webSocketMessage(ws, message) {
    if (typeof message !== 'string' || message.length > MAX_SOCKET_MESSAGE) return;
    let msg;
    try { msg = JSON.parse(message); } catch { return; }
    if (!msg || typeof msg !== 'object') return;
    const reply = (data) => ws.send(JSON.stringify({ type: 'reply', id: msg.id, ...data }));
    const role = (ws.deserializeAttachment() || {}).role;
    // The page was shown or hidden: decides whether "your turn" needs a notification.
    // It also decides whether the other player sees this one as online or away.
    if (msg.type === 'presence') {
      ws.serializeAttachment({ ...(ws.deserializeAttachment() || {}), visible: msg.visible !== false, since: Date.now() });
      if (this.presenceChanged()) await this.scheduleAlarm();
      return;
    }
    if (!this.game) { reply(fail(404, 'This game has ended')); ws.close(GONE, 'Game over'); return; }
    if (role !== 'X' && role !== 'O') { reply(fail(403, 'Spectators can only watch')); return; }

    if (msg.type === 'typing') { this.typing(role, msg.typing !== false); return; } // no reply needed
    if (msg.type === 'seen') { await this.seen(role, msg.chatId, msg.read === true); return; } // nor here
    if (msg.type === 'move') reply(await this.move(role, msg.board, msg.cell));
    else if (msg.type === 'chat') reply(await this.say(role, msg.text, msg.replyTo));
    else if (msg.type === 'react') reply(await this.react(role, msg.chatId, msg.emoji));
    else if (msg.type === 'edit') reply(await this.editChat(role, msg.chatId, msg.text));
    else if (msg.type === 'unsend') reply(await this.unsendChat(role, msg.chatId));
    else if (msg.type === 'draw') reply(await this.draw(role, msg.action));
    else reply(fail(400, 'Unknown request'));
  }

  async move(role, board, cell) {
    const g = this.game;
    if (g.status !== 'active') return fail(409, 'The game is over');
    if (g.turn !== role) return fail(409, "It's not your turn");
    const otherJoined = g.players[otherRole(role)].tokenHash;
    if (!otherJoined) return fail(409, 'Wait for your opponent to join');
    let next;
    try {
      next = applyMove(stripServerFields(g), board, cell);
    } catch {
      return fail(400, 'That move is not allowed');
    }
    this.game = { ...g, ...next, players: g.players };
    // Moving instead of answering a draw offer turns it down.
    if (this.game.drawOffer && this.game.drawOffer !== role) this.game.drawOffer = null;
    if (this.game.status === 'finished') this.game.drawOffer = null;
    this.touch();
    if (this.game.status === 'finished') await this.recordResult();
    await this.save();
    const state = publicState(this.game);
    this.broadcast({ type: 'state', state });
    await this.afterChange();
    // The opponent isn't looking at the app (no page open on this game, or only hidden ones: another
    // tab, the app in the background, a locked phone) and it's now their turn: tell them.
    const upNext = this.game.turn;
    if (this.game.status === 'active' && this.game.players[upNext].user && !this.looking(upNext)) {
      this.ctx.waitUntil(accounts(this.env).yourTurn(this.game.players[upNext].user, this.game.code, this.game.players[role].name)
        .catch((err) => console.error('turn notification failed', err)));
    }
    return { ok: true, state };
  }

  // replyTo: the chat message (id) this one answers, if it's a reply. It's kept with the message its
  // thread started from (a reply to a reply joins the same thread, like iMessage).
  async say(role, text, replyTo) {
    if (this.game.status !== 'active') return fail(409, 'The game is over');
    const clean = cleanMessage(text);
    if (clean.error) return clean;
    let thread = null;
    if (replyTo != null) {
      const m = this.chat.find((c) => c.id === replyTo);
      if (!m || m.unsent) return fail(404, 'The message you replied to is gone');
      thread = m.replyTo || m.id;
    }
    const now = Date.now();
    const recent = (this.recentChats.get(role) || []).filter((t) => now - t < CHAT_BURST_MS);
    if (recent.length >= CHAT_BURST) return fail(429, 'Slow down a little');
    recent.push(now);
    this.recentChats.set(role, recent);

    const last = this.chat[this.chat.length - 1];
    this.chat.push({ id: (last ? last.id : 0) + 1, from: role, text: clean.text, at: new Date(now).toISOString(), ...(thread ? { replyTo: thread } : {}) });
    if (this.chat.length > MAX_CHAT_MESSAGES) this.chat.splice(0, this.chat.length - MAX_CHAT_MESSAGES);
    this.game.lastActivity = now;
    await this.ctx.storage.put({ chat: this.chat, game: this.game });
    // Players only: spectators never get the chat.
    this.broadcast({ type: 'chat', chat: this.chat }, ['X', 'O']);
    // The other player isn't looking at this game (closed, hidden, or a locked phone): a
    // notification, like a message from a friend.
    const other = otherRole(role);
    if (this.game.players[other].user && !this.looking(other)) {
      this.ctx.waitUntil(accounts(this.env).gameChat(this.game.players[other].user, this.game.code, this.game.players[role].name, clean.text)
        .catch((err) => console.error('chat notification failed', err)));
    }
    return { ok: true, chat: this.chat };
  }

  // React to a chat message (either player's), or take my reaction off (emoji ''). One reaction
  // per player per message, kept on the message as reactions: { X?: emoji, O?: emoji }.
  async react(role, chatId, emoji) {
    if (this.game.status !== 'active') return fail(409, 'The game is over');
    const e = String(emoji ?? '');
    if (e && !isReaction(e)) return fail(400, 'Not a reaction');
    const now = Date.now();
    const key = `react:${role}`;
    const recent = (this.recentChats.get(key) || []).filter((t) => now - t < CHAT_BURST_MS);
    if (recent.length >= REACT_BURST) return fail(429, 'Slow down a little');
    recent.push(now);
    this.recentChats.set(key, recent);
    const i = this.chat.findIndex((m) => m.id === chatId);
    if (i < 0 || this.chat[i].unsent) return fail(404, 'That message is gone');
    const reactions = { ...(this.chat[i].reactions || {}) };
    delete reactions[role];
    if (e) reactions[role] = e;
    const { reactions: _old, ...rest } = this.chat[i];
    this.chat[i] = Object.keys(reactions).length ? { ...rest, reactions } : rest;
    this.game.lastActivity = now;
    await this.ctx.storage.put({ chat: this.chat, game: this.game });
    this.broadcast({ type: 'chat', chat: this.chat }, ['X', 'O']);
    return { ok: true, chat: this.chat };
  }

  // One of the player's own chat messages, to edit or unsend. -> { i } (its place in the chat) or an error
  myChat(role, chatId) {
    if (this.game.status !== 'active') return fail(409, 'The game is over');
    const now = Date.now();
    const key = `change:${role}`;
    const recent = (this.recentChats.get(key) || []).filter((t) => now - t < CHAT_BURST_MS);
    if (recent.length >= REACT_BURST) return fail(429, 'Slow down a little');
    recent.push(now);
    this.recentChats.set(key, recent);
    const i = this.chat.findIndex((m) => m.id === chatId && m.from === role);
    if (i < 0 || this.chat[i].unsent) return fail(404, 'That message is gone');
    return { i };
  }

  // Change what one of my chat messages says, within the limits in site/js/rules.js. What it said
  // before is kept on it as edits: [{ text, at }], oldest first, for both players to see.
  async editChat(role, chatId, text) {
    const found = this.myChat(role, chatId);
    if (found.error) return found;
    const clean = cleanMessage(text);
    if (clean.error) return clean;
    const m = this.chat[found.i];
    if (clean.text === m.text) return { ok: true, chat: this.chat };
    const edits = m.edits || [];
    const why = whyNoEdit(m.at, edits.length);
    if (why) return fail(409, why);
    const now = new Date().toISOString();
    return this.chatChanged(found.i, { ...m, text: clean.text, edits: [...edits, { text: m.text, at: m.editedAt || m.at }], editedAt: now });
  }

  // Take back one of my chat messages, within the limit in site/js/rules.js. Its text, earlier
  // versions and reactions are deleted; only the fact that there was a message stays.
  async unsendChat(role, chatId) {
    const found = this.myChat(role, chatId);
    if (found.error) return found;
    const m = this.chat[found.i];
    const why = whyNoUnsend(m.at);
    if (why) return fail(409, why);
    return this.chatChanged(found.i, { id: m.id, from: m.from, text: '', at: m.at, unsent: true });
  }

  // Save a changed chat message and send both players the chat.
  async chatChanged(i, message) {
    this.chat[i] = message;
    this.game.lastActivity = Date.now();
    await this.ctx.storage.put({ chat: this.chat, game: this.game });
    this.broadcast({ type: 'chat', chat: this.chat }, ['X', 'O']);
    return { ok: true, chat: this.chat };
  }

  // Chat messages up to chatId are on this player's screen: kept, and shown to the other player
  // as "Read". (Pages from before also say when messages only arrived, without read: ignored.)
  async seen(role, chatId, read) {
    if (!read || !Number.isInteger(chatId) || !this.chat.length) return;
    const upTo = Math.min(chatId, this.chat[this.chat.length - 1].id);
    if (upTo <= (this.receipts[role]?.read || 0)) return;
    this.receipts = { ...this.receipts, [role]: { read: upTo, readAt: new Date().toISOString() } };
    await this.ctx.storage.put('receipts', this.receipts);
    this.broadcast({ type: 'receipts', receipts: this.receipts }, ['X', 'O']);
  }

  // A player started or stopped typing in the chat: tell the other one (never stored).
  typing(role, typing) {
    if (this.game.status !== 'active') return;
    const now = Date.now();
    const key = `typing:${role}`;
    const recent = (this.recentChats.get(key) || []).filter((t) => now - t < TYPING_BURST_MS);
    if (recent.length >= TYPING_BURST) return;
    recent.push(now);
    this.recentChats.set(key, recent);
    this.broadcast({ type: 'typing', from: role, typing }, [otherRole(role)]);
  }

  // Draw offers. A player offers; the other accepts (the game ends in a draw) or declines. Making
  // a move instead of answering also declines. Each player can offer once per position, so a
  // declined offer can't be repeated until someone has moved.
  async draw(role, action) {
    const g = this.game;
    if (g.status !== 'active') return fail(409, 'The game is over');
    if (!g.players.X.tokenHash || !g.players.O.tokenHash) return fail(409, 'Wait for your opponent to join');
    const other = otherRole(role);
    g.drawOfferedAt = g.drawOfferedAt || {};
    if (action === 'offer') {
      if (g.drawOffer === role) return fail(409, 'You already offered a draw');
      if (g.drawOffer === other) return fail(409, 'Your opponent already offered a draw: accept it instead');
      if (g.drawOfferedAt[role] === g.moves.length) return fail(409, 'You can offer again after the next move');
      g.drawOffer = role;
      g.drawOfferedAt[role] = g.moves.length;
    } else if (action === 'accept') {
      if (g.drawOffer !== other) return fail(409, 'There is no draw offer to accept');
      g.drawOffer = null;
      g.status = 'finished';
      g.winner = 'draw';
      g.drawAgreed = true;
      g.nextBoard = null;
    } else if (action === 'decline') {
      if (g.drawOffer !== other) return fail(409, 'There is no draw offer to decline');
      g.drawOffer = null;
    } else {
      return fail(400, 'Unknown request');
    }
    this.touch();
    if (g.status === 'finished') await this.recordResult();
    await this.save();
    const state = publicState(g);
    this.broadcast({ type: 'state', state });
    await this.afterChange();
    return { ok: true, state };
  }

  // The game ended: if a signed-in player was in it, update ratings (rated games) and save it to
  // their game history, once. The rating changes are kept in the game (ratingChange) so both
  // players see them.
  async recordResult() {
    const g = this.game;
    if (g.resultRecorded || g.ratingRecorded) return;
    g.resultRecorded = true;
    if (g.players.X.user || g.players.O.user) this.tellStopped(g.code); // over: off the players' lists
    if (!g.players.X.user && !g.players.O.user) return;
    const p = (role) => ({ user: g.players[role].user, name: g.players[role].name, rating: g.players[role].rating ?? null });
    // Left or agreed a draw before MIN_RATED_MOVES moves: not rated (so two accounts can't trade
    // rating with instant forfeits).
    if (isRated(g) && (g.forfeitedBy || g.drawAgreed) && g.moves.length < MIN_RATED_MOVES) g.unratedReason = 'short';
    try {
      const result = await accounts(this.env).finishGame({
        code: g.code,
        X: p('X'),
        O: p('O'),
        winner: g.winner,
        reason: g.forfeitedBy ? 'forfeit' : g.drawAgreed ? 'agreed' : g.winner === 'draw' ? 'draw' : 'win',
        rated: isRated(g) && !g.unratedReason,
        stakes: g.stakes || null,
        moves: g.moves,
        startedAt: g.createdAt,
        inviteId: g.inviteId || null,
      });
      g.ratingChange = result.ratingChange;
      g.historyId = result.id;
    } catch (err) {
      console.error('saving the result failed', err);
    }
  }

  async webSocketClose(ws, code) {
    try { ws.close(code === 1005 || code === 1006 ? 1000 : code, 'Bye'); } catch {}
    await this.socketGone(ws);
  }

  async webSocketError(ws) {
    await this.socketGone(ws);
  }

  async socketGone(ws) {
    if (!this.game) return;
    const role = (ws.deserializeAttachment() || {}).role;
    if (role === 'watch') this.broadcastSpectators(ws);
    else if (role === this.game.host) {
      this.game.hostSeenAt = Date.now();
      await this.ctx.storage.put('game', this.game);
    }
    if (role !== 'watch') this.presenceChanged(ws);
    await this.afterChange(ws);
  }

  // Deletes the game once it has expired (see the top of this file), or checks again later. While
  // a player is looking at the game, it also checks every minute whether they still are (a phone
  // that goes to sleep stops pinging without a word), so the other player sees them go away.
  async alarm() {
    if (!this.game) return;
    const now = Date.now();
    if (this.deadline(now) <= now) { await this.purge(); return; }
    this.presenceChanged();
    await this.scheduleAlarm();
  }

  // The next alarm: when the game should be deleted, or sooner to check who's online.
  async scheduleAlarm(leaving = null) {
    if (!this.game) return;
    const now = Date.now();
    const due = this.deadline(now, leaving);
    const anyoneLooking = ['X', 'O'].some((role) => this.looking(role, leaving));
    await this.ctx.storage.setAlarm(anyoneLooking ? Math.min(due, now + PRESENCE_CHECK_MS) : due);
  }

  // Whether each player has this game open right now, as the other player (and spectators) see it:
  //   'online'   looking at it (see lookingAt)
  //   'away'     open, but not being looked at: another tab, the app in the background, a phone
  //              that went to sleep
  //   'offline'  not open anywhere
  presence(leaving = null) {
    const of = (role) => (this.looking(role, leaving) ? 'online' : this.connected(role, leaving) ? 'away' : 'offline');
    return { X: of('X'), O: of('O') };
  }

  // Tell every page if who's online changed. -> true if it did.
  presenceChanged(leaving = null) {
    if (!this.game) return false;
    const presence = this.presence(leaving);
    const key = JSON.stringify(presence);
    if (key === this.shownPresence) return false;
    this.shownPresence = key;
    this.broadcast({ type: 'presence', presence }, null, leaving);
    return true;
  }

  // When this game should be deleted, given who's connected now.
  deadline(now, leaving = null) {
    const g = this.game;
    if (g.status !== 'active') return Date.parse(g.updatedAt) + FINISHED_KEEP_MS;
    if (!g.players[otherRole(g.host)].tokenHash) {
      return this.connected(g.host, leaving) ? now + OPEN_GAME_TTL_MS : g.hostSeenAt + OPEN_GAME_TTL_MS;
    }
    const anyone = this.connected('X', leaving) || this.connected('O', leaving);
    return anyone ? now + IDLE_TTL_MS : g.lastActivity + IDLE_TTL_MS;
  }

  // After anything changes: set when to check for deletion (and who's online), and update the lobby.
  async afterChange(leaving = null) {
    if (!this.game) return;
    await this.scheduleAlarm(leaving);
    await this.tellLobby(leaving);
  }

  async tellLobby(leaving = null) {
    const entry = this.game ? lobbyEntry(this.game, this.connected(this.game.host, leaving)) : null;
    const key = JSON.stringify(entry);
    if (key === this.lobbyKey) return;
    this.lobbyKey = key;
    try {
      await lobby(this.env).set(this.code(), entry);
    } catch (err) {
      this.lobbyKey = undefined; // try again next time
      console.error('lobby update failed', err);
    }
  }

  code() {
    return this.game ? this.game.code : this.lastCode;
  }

  // Delete everything this game stored and close every socket.
  async purge() {
    // Deleted without an end (a finished game's invitation already says how it went).
    if (this.game && this.game.status === 'active' && !this.game.declined) {
      this.tellInvite({ status: this.game.players[otherRole(this.game.host)].tokenHash ? 'unfinished' : 'cancelled' });
    }
    if (this.game && (this.game.players.X.user || this.game.players.O.user)) this.tellStopped(this.game.code);
    this.lastCode = this.game && this.game.code;
    for (const ws of this.ctx.getWebSockets()) {
      try { ws.close(GONE, 'This game has ended'); } catch {}
    }
    this.game = null;
    this.chat = [];
    this.receipts = {};
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    if (this.lastCode) {
      try { await lobby(this.env).set(this.lastCode, null); } catch (err) { console.error('lobby update failed', err); }
    }
    this.lobbyKey = undefined;
  }

  touch() {
    const now = Date.now();
    this.game.updatedAt = new Date(now).toISOString();
    this.game.lastActivity = now;
  }

  async save() {
    await this.ctx.storage.put({ game: this.game, chat: this.chat });
  }

  sockets(tag, leaving = null) {
    return this.ctx.getWebSockets(tag).filter((ws) => ws !== leaving && ws.readyState === WebSocket.OPEN);
  }

  connected(role, leaving = null) {
    return this.sockets(role, leaving).length > 0;
  }

  // A page open on this game that someone is looking at right now (accounts.js, lookingAt).
  looking(role, leaving = null) {
    return this.sockets(role, leaving).some((ws) => lookingAt(this.ctx, ws));
  }

  spectatorCount(leaving = null) {
    return this.sockets('watch', leaving).length;
  }

  broadcast(message, tags = null, leaving = null) {
    const text = JSON.stringify(message);
    const list = tags ? tags.flatMap((t) => this.sockets(t, leaving)) : this.sockets(undefined, leaving);
    for (const ws of list) {
      try { ws.send(text); } catch {}
    }
  }

  broadcastSpectators(leaving = null) {
    this.broadcast({ type: 'spectators', spectators: this.spectatorCount(leaving) }, null, leaving);
  }
}

// ---------- the lobby ----------

export class Lobby extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.entries = new Map(); // code -> entry
    ctx.blockConcurrencyWhile(async () => {
      for (const [key, entry] of await ctx.storage.list({ prefix: 'g:' })) this.entries.set(key.slice(2), entry);
    });
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  // A game tells the lobby how it should be listed now (null: not listed).
  async set(code, entry) {
    const { at: _at, ...current } = this.entries.get(code) || {};
    if (JSON.stringify(this.entries.has(code) ? current : null) === JSON.stringify(entry)) return;
    if (entry) {
      entry.at = Date.now();
      this.entries.set(code, entry);
      await this.ctx.storage.put(`g:${code}`, entry);
    } else {
      this.entries.delete(code);
      await this.ctx.storage.delete(`g:${code}`);
    }
    const text = JSON.stringify({ type: 'lobby', ...this.list() });
    for (const ws of this.ctx.getWebSockets()) {
      try { ws.send(text); } catch {}
    }
  }

  list() {
    const open = [];
    const live = [];
    const cutoff = Date.now() - IDLE_TTL_MS - 60 * 60 * 1000; // a game that never said goodbye
    for (const [code, entry] of this.entries) {
      if (entry.at < cutoff) {
        this.entries.delete(code);
        this.ctx.storage.delete(`g:${code}`);
        continue;
      }
      const { kind, at, ...rest } = entry;
      (kind === 'open' ? open : live).push(rest);
    }
    open.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    live.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return { open, live };
  }

  async fetch(request) {
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    server.send(JSON.stringify({ type: 'lobby', ...this.list() }));
    return upgradeResponse(request, client);
  }

  async webSocketMessage() {}

  async webSocketClose(ws, code) {
    try { ws.close(code === 1005 || code === 1006 ? 1000 : code, 'Bye'); } catch {}
  }
}

// How a game appears in the lobby. Only games whose host chose to make them public are listed.
function lobbyEntry(g, hostHere) {
  if (g.status !== 'active') return null;
  const guestJoined = Boolean(g.players[otherRole(g.host)].tokenHash);
  if (g.open && !guestJoined) {
    if (!hostHere) return null; // the host closed the page: hide it until they're back
    return {
      kind: 'open', code: g.code, hostName: g.players[g.host].name, hostRole: g.sidePending ? null : g.host,
      sidePending: Boolean(g.sidePending), hostRating: g.players[g.host].rating ?? null,
      rated: g.ratedChoice !== false && Boolean(g.players[g.host].user), createdAt: g.createdAt, watchable: g.watchable,
    };
  }
  if (g.watchable && guestJoined) {
    return {
      kind: 'live', code: g.code, X: g.players.X.name, O: g.players.O.name,
      ratings: { X: g.players.X.rating ?? null, O: g.players.O.rating ?? null }, rated: isRated(g),
      moves: g.moves.length, turn: g.turn, updatedAt: g.updatedAt,
    };
  }
  return null;
}

// ---------- helpers ----------

// A socket we won't keep: accept it only to close it with a reason the page can read.
function refuse(request, client, server, code, reason) {
  server.accept();
  server.close(code, reason);
  return upgradeResponse(request, client);
}

// What pages get: no token hashes, and none of the server's own bookkeeping.
function publicState(g) {
  const copy = stripServerFields(g);
  const player = (p) => ({
    name: p.name,
    joined: Boolean(p.tokenHash),
    account: Boolean(p.user),     // signed in: the name is their username
    rating: p.rating ?? null,     // their rating when the game started
    avatar: p.avatar || null,     // their profile picture (accounts only)
    reservedFor: p.reservedFor || null, // an invitation only this account can accept
  });
  copy.players = { X: player(g.players.X), O: player(g.players.O) };
  copy.rated = isRated(g);
  copy.stakes = g.stakes || null;       // rated: what a win, draw or loss does to each rating
  copy.drawOffer = g.drawOffer || null; // the player offering a draw
  copy.drawOfferedAt = g.drawOfferedAt || {};
  copy.historyId = g.historyId || null; // the saved game, for a replay from the history
  copy.ratedChoice = g.ratedChoice !== false; // older games had no setting: rated
  copy.ratedCapped = Boolean(g.ratedCapped);  // unrated: this pair's rated games for today are used up
  copy.unratedReason = g.unratedReason || null; // 'short': ended before minRatedMoves, so not rated
  copy.minRatedMoves = MIN_RATED_MOVES;
  copy.ratingChange = g.ratingChange || null;
  copy.declined = Boolean(g.declined); // the invited friend turned it down (the game is then closed)
  return copy;
}

function stripServerFields(g) {
  const { lastActivity, hostSeenAt, ratingRecorded, resultRecorded, ratingChange, stakes, drawOffer, drawOfferedAt, historyId,
    ratedCapped, unratedReason, inviteId, ...rest } = structuredClone(g);
  return rest;
}

// The host is logged in and chose a rated game, so only logged-in players may join. (Games made
// before the choice existed have no setting, and count as rated.)
function hostWantsRated(g) {
  return g.ratedChoice !== false && Boolean(g.players[g.host].user);
}

// Rated: the host left it rated, and both players are signed in. (A game reserved for a friend
// counts as rated from the start.)
function isRated(g) {
  if (g.ratedChoice === false || g.ratedCapped) return false;
  const guest = g.players[otherRole(g.host)];
  return Boolean(g.players[g.host].user && (guest.user || guest.reservedFor));
}

async function roleForToken(g, token) {
  if (typeof token !== 'string' || !token) return null;
  const hash = await sha256(token);
  for (const role of ['X', 'O']) {
    const p = g.players[role];
    if (p.tokenHash && (hash === p.tokenHash || (p.moreTokens || []).includes(hash))) return role;
  }
  return null;
}

const otherRole = (role) => (role === 'X' ? 'O' : 'X');
const SELF_PLAY = "You can't play against yourself. Send the code to someone else.";

// The page's device id (a random value it keeps), stored only as a hash, or null if it didn't send one.
async function deviceHash(device) {
  return typeof device === 'string' && /^[0-9a-f]{32}$/.test(device) ? sha256(`device:${device}`) : null;
}
const fail = (status, error) => ({ error, status });

// Control characters and the invisible right-to-left / override marks (which can make a name or
// message look like something else) are removed from everything players type.
const INVISIBLE = /[\u0000-\u0008\u000b-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g;

function cleanName(value) {
  const name = typeof value === 'string' ? value.replace(INVISIBLE, '').trim().replace(/\s+/g, ' ') : '';
  if (!name) return fail(400, 'Both player names are required');
  if (name.length > MAX_NAME_LENGTH) return fail(400, `Names can be at most ${MAX_NAME_LENGTH} characters`);
  return { name };
}

function cleanMessage(value) {
  const text = cleanText(value);
  if (!text) return fail(400, 'Type a message first');
  if (text.length > MAX_CHAT_LENGTH) return fail(400, `Messages can be at most ${MAX_CHAT_LENGTH} characters`);
  return { text };
}

function randomInt(n) {
  return crypto.getRandomValues(new Uint32Array(1))[0] % n;
}

function randomToken() {
  return Array.from(crypto.getRandomValues(new Uint8Array(24)), (b) => b.toString(16).padStart(2, '0')).join('');
}

async function sha256(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

// A JSON object from the request body (at most MAX_BODY_BYTES), or {} for anything else.
async function readJson(request) {
  try {
    const text = await request.text();
    if (text.length > MAX_BODY_BYTES) return {};
    const data = JSON.parse(text);
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  } catch {
    return {};
  }
}

// Sent with every response: nothing cached, no type sniffing, never framed, no referrer, and a
// policy that lets the response run nothing at all (it's data, never a page).
const SECURITY_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  'X-Frame-Options': 'DENY',
  'Strict-Transport-Security': 'max-age=31536000',
  'Cross-Origin-Resource-Policy': 'cross-origin',
};

function json(data, status = 200, headers = {}) {
  const { status: _s, ...body } = data || {}; // `status` here is the HTTP status of an error
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...SECURITY_HEADERS, ...headers },
  });
}

// ALLOWED_ORIGINS: comma separated; an entry like https://*.example.pages.dev allows its subdomains.
// Pages on localhost may only use a server that is itself running locally (npm run dev).
function originAllowed(origin, env, url) {
  const local = /^(localhost|127\.0\.0\.1)$/.test(url.hostname);
  if (local && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return true;
  return (env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean).some((allowed) => {
    if (!allowed.includes('*.')) return allowed === origin;
    const [scheme, rest] = allowed.split('*.');
    return origin.startsWith(scheme) && origin.endsWith(`.${rest}`);
  });
}

function corsHeaders(origin, env, url) {
  if (!originAllowed(origin, env, url)) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '600',
    'Vary': 'Origin',
  };
}
