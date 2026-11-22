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
//
// Accounts are optional. A player who is signed in sends `Authorization: Bearer <token>` and plays
// under their username; a game where both players are signed in is rated.
//
// HTTP routes (each answers JSON):
//   POST   /games              { hostName, guestName, open, side, watchable, rated }  -> { code, token, role, state }
//                               rated: false makes it unrated even if both players are signed in
//   GET    /games/:code                                -> { state }   (who's playing, options; never the chat)
//   POST   /games/:code/join   { name }                -> { token, role, state }
//   DELETE /games/:code        { token }               -> { deleted: true }   (a player leaving: a forfeit if both are in)
//   GET    /lobby                                      -> { open: [...], live: [...] }
//   POST   /games  with { friend: username } (signed in)   a private game only that friend can join;
//                                                     they get an invitation message
// Accounts (see accounts.js):
//   POST   /auth/register  { username, password }  -> { token, user }
//   POST   /auth/login     { username, password }  -> { token, user }
//   POST   /auth/logout                            -> { ok }
//   GET    /me                                     -> { user }
//   GET    /me/games?before=<id>                   -> { games, hasMore }   (my game history, newest first)
//   GET    /me/games/:id                           -> { game }             (one game, with its moves)
//   POST   /me/password    { oldPassword, newPassword }
//   DELETE /me             { password }            -> { deleted }
//   GET    /users/:name                            -> { user }      (rating, record, avatar)
//   GET    /users?search=<start of a username>     -> { users }     (signed in: for adding friends)
//   POST   /me/avatar      { avatar }              -> { user }      (one of site/js/avatars.js)
//   GET    /leaderboard                            -> { users }
//   GET    /friends                                -> { friends, incoming, outgoing }
//   POST   /friends        { username }            ask, or accept their request
//   DELETE /friends/:name                          remove, decline or cancel
//   GET    /messages/:name?before=<id>             -> { messages, hasMore }
//   POST   /messages/:name { text }                -> { message }
//   POST   /messages/:name/read
// WebSockets:
//   /games/:code/live?token=<token>   a player. Gets { type: 'sync', state, chat, spectators } on connecting, then
//                                     'state', 'chat' and 'spectators' messages. Sends
//                                     { id, type: 'move', board, cell }, { id, type: 'chat', text } and
//                                     { id, type: 'draw', action: 'offer' | 'accept' | 'decline' }, and gets
//                                     { type: 'reply', id, ok: true, ... } or { type: 'reply', id, error, status } back.
//   /games/:code/live?watch=1         a spectator (watchable games only): the same, without the chat.
//   /lobby/live                       { type: 'lobby', open, live } now and whenever it changes.
//   /me/live?token=<sign-in token>    friends, messages and my rating, pushed live (see accounts.js).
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

import { DurableObject } from 'cloudflare:workers';
import { newBoardState, applyMove } from '../../site/js/game.js';
import { Accounts } from './accounts.js';
import { stakes as eloStakes } from './rating.js';

export { Accounts };

const FINISHED_KEEP_MS = 30 * 1000;
const OPEN_GAME_TTL_MS = 30 * 60 * 1000;
const IDLE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_NAME_LENGTH = 20;
const MAX_CHAT_LENGTH = 500;
const MAX_CHAT_MESSAGES = 100;
const CHAT_BURST = 5;                 // at most this many messages...
const CHAT_BURST_MS = 5 * 1000;       // ...per this long, per player
const GONE = 4404;                    // socket close codes
const FORBIDDEN = 4403;

// ---------- the Worker: HTTP routes, and handing sockets to the right object ----------

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin') || '';
    const cors = corsHeaders(origin, env);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });

    const parts = url.pathname.split('/').filter(Boolean);
    const isSocket = (request.headers.get('Upgrade') || '').toLowerCase() === 'websocket';
    if (isSocket) {
      // Browsers always send Origin on a WebSocket; only our own site may connect.
      if (!originAllowed(origin, env)) return new Response('Origin not allowed', { status: 403 });
      if (parts.length === 2 && parts[0] === 'lobby' && parts[1] === 'live') return lobby(env).fetch(request);
      if (parts.length === 2 && parts[0] === 'me' && parts[1] === 'live') return accounts(env).fetch(request);
      if (parts.length === 3 && parts[0] === 'games' && /^\d{6}$/.test(parts[1]) && parts[2] === 'live') {
        return game(env, parts[1]).fetch(request);
      }
      return new Response('Not found', { status: 404 });
    }

    try {
      const result = await route(request, url, parts, env);
      return json(result, result.error ? result.status || 400 : 200, cors);
    } catch (err) {
      console.error(err);
      return json({ error: 'Server error' }, 500, cors);
    }
  },
};

async function route(request, url, parts, env) {
  const method = request.method;
  if (parts.length === 1 && parts[0] === 'lobby' && method === 'GET') return lobby(env).list();
  if (parts[0] === 'auth' || parts[0] === 'me' || parts[0] === 'users' || parts[0] === 'leaderboard'
    || parts[0] === 'friends' || parts[0] === 'messages') {
    return accountRoute(request, url, parts, env);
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
        const sent = await accounts(env).invite(user.username, friend.username, code);
        if (sent.error) {
          await game(env, code).leave(result.token);
          return sent;
        }
      }
      return result;
    }
    return fail(503, 'Could not find a free game code, try again');
  }

  const code = parts[1];
  if (!/^\d{6}$/.test(code || '')) return fail(400, 'Game codes are 6 digits');
  const stub = game(env, code);
  if (parts.length === 2 && request.method === 'GET') return stub.info();
  if (parts.length === 2 && request.method === 'DELETE') return stub.leave((await readJson(request)).token);
  if (parts.length === 3 && parts[2] === 'join' && request.method === 'POST') return stub.join((await readJson(request)).name, user);
  return fail(404, 'Not found');
}

async function accountRoute(request, url, parts, env) {
  const a = accounts(env);
  const method = request.method;
  const token = bearer(request);
  const ip = request.headers.get('CF-Connecting-IP') || 'local';
  const [first, second, third] = parts;
  const name = second ? decodeURIComponent(second) : '';

  if (first === 'auth' && method === 'POST' && parts.length === 2) {
    const body = await readJson(request);
    if (second === 'register') return a.register(body.username, body.password, ip);
    if (second === 'login') return a.login(body.username, body.password, ip);
    if (second === 'logout') return a.logout(token);
  }
  if (first === 'me' && parts.length === 1) {
    if (method === 'GET') return a.me(token);
    if (method === 'DELETE') return a.deleteAccount(token, (await readJson(request)).password);
  }
  if (first === 'me' && second === 'games' && method === 'GET') {
    if (parts.length === 2) return a.history(token, url.searchParams.get('before'));
    if (parts.length === 3) return a.historyGame(token, third);
  }
  if (first === 'me' && second === 'password' && method === 'POST' && parts.length === 2) {
    const body = await readJson(request);
    return a.changePassword(token, body.oldPassword, body.newPassword);
  }
  if (first === 'users' && parts.length === 2 && method === 'GET') return a.profile(name);
  if (first === 'users' && parts.length === 1 && method === 'GET') return a.search(token, url.searchParams.get('search'));
  if (first === 'me' && second === 'avatar' && method === 'POST' && parts.length === 2) return a.setAvatar(token, (await readJson(request)).avatar);
  if (first === 'leaderboard' && parts.length === 1 && method === 'GET') return a.leaderboard();
  if (first === 'friends') {
    if (parts.length === 1 && method === 'GET') return a.friends(token);
    if (parts.length === 1 && method === 'POST') return a.addFriend(token, (await readJson(request)).username);
    if (parts.length === 2 && method === 'DELETE') return a.removeFriend(token, name);
  }
  if (first === 'messages' && second) {
    if (parts.length === 2 && method === 'GET') return a.messages(token, name, url.searchParams.get('before'));
    if (parts.length === 2 && method === 'POST') return a.sendMessage(token, name, (await readJson(request)).text);
    if (parts.length === 3 && third === 'read' && method === 'POST') return a.markRead(token, name);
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

// ---------- one game ----------

export class Game extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.game = null;   // the stored game (see create()), or null if there is none
    this.chat = [];
    this.lobbyKey = undefined; // what we last told the lobby, so it isn't told the same thing twice
    this.recentChats = new Map(); // role -> times of that player's latest messages
    ctx.blockConcurrencyWhile(async () => {
      this.game = (await ctx.storage.get('game')) || null;
      this.chat = (await ctx.storage.get('chat')) || [];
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
    const ratedChoice = body.rated !== false; // the host's setting; rated only if both are signed in
    const hostName = user ? { name: user.username } : cleanName(body.hostName);
    if (hostName.error) return hostName;
    // An open game's opponent names themselves.
    const guestName = friend ? { name: friend.username } : open ? { name: null } : cleanName(body.guestName);
    if (guestName.error) return guestName;
    const host = body.side === 'O' ? 'O' : body.side === 'random' ? (randomInt(2) ? 'O' : 'X') : 'X';
    const guest = otherRole(host);

    const token = randomToken();
    const now = Date.now();
    const players = {};
    players[host] = { name: hostName.name, tokenHash: await sha256(token), user: user ? user.username : null, rating: user ? user.rating : null, avatar: user ? user.avatar : null };
    players[guest] = { name: guestName.name, tokenHash: null, user: null, rating: null, reservedFor: friend ? friend.username : null };
    this.game = {
      code,
      createdAt: new Date(now).toISOString(),
      updatedAt: new Date(now).toISOString(),
      host,
      open,
      watchable,
      ratedChoice,
      players: { X: players.X, O: players.O },
      ...newBoardState(),
      lastActivity: now,
      hostSeenAt: now,
    };
    this.chat = [];
    await this.save();
    await this.afterChange();
    return { code, token, role: host, state: publicState(this.game) };
  }

  async info() {
    if (!this.game) return fail(404, 'No game with that code');
    return { state: publicState(this.game) };
  }

  // user: the joiner's account ({ username, rating }) if signed in.
  async join(name, user = null) {
    if (!this.game) return fail(404, 'No game with that code');
    const g = this.game;
    const role = otherRole(g.host);
    if (g.players[role].tokenHash) return fail(409, 'Someone already joined this game');
    if (g.status !== 'active') return fail(409, 'The game is over');
    const reserved = g.players[role].reservedFor;
    if (reserved && (!user || user.username.toLowerCase() !== reserved.toLowerCase())) {
      return fail(403, `This game is for ${reserved}. Sign in as ${reserved} to join.`);
    }
    if (user && g.players[g.host].user && g.players[g.host].user.toLowerCase() === user.username.toLowerCase()) {
      return fail(409, "That's your own game. Send the code to someone else.");
    }
    if (user) {
      g.players[role].name = user.username;
      g.players[role].user = user.username;
      g.players[role].rating = user.rating;
      g.players[role].avatar = user.avatar;
    } else if (g.open) {
      if (typeof name !== 'string' || !name.trim()) return fail(400, 'Enter your name to join');
      const clean = cleanName(name);
      if (clean.error) return clean;
      g.players[role].name = clean.name;
    }
    const token = randomToken();
    g.players[role].tokenHash = await sha256(token);
    // Both in: fix what a rated game's result does to each rating (shown during the game).
    if (isRated(g) && g.players.X.user && g.players.O.user) g.stakes = eloStakes(g.players.X.rating, g.players.O.rating);
    this.touch();
    await this.save();
    this.broadcast({ type: 'state', state: publicState(g) });
    await this.afterChange();
    return { token, role, state: publicState(g) };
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
    if (!this.game) return refuse(client, server, GONE, 'No game with that code');
    const g = this.game;

    let tag;
    if (url.searchParams.get('watch')) {
      if (!g.watchable) return refuse(client, server, FORBIDDEN, 'This game is private');
      tag = 'watch';
    } else {
      tag = await roleForToken(g, url.searchParams.get('token'));
      if (!tag) return refuse(client, server, FORBIDDEN, 'Not a player in this game');
    }

    this.ctx.acceptWebSocket(server, [tag]);
    server.serializeAttachment({ role: tag });
    const hello = { type: 'sync', state: publicState(g), spectators: this.spectatorCount() };
    if (tag !== 'watch') hello.chat = this.chat;
    server.send(JSON.stringify(hello));

    if (tag === 'watch') this.broadcastSpectators();
    else if (tag === g.host) g.hostSeenAt = Date.now();
    await this.afterChange();
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, message) {
    let msg;
    try { msg = JSON.parse(message); } catch { return; }
    const reply = (data) => ws.send(JSON.stringify({ type: 'reply', id: msg.id, ...data }));
    const role = (ws.deserializeAttachment() || {}).role;
    if (!this.game) { reply(fail(404, 'This game has ended')); ws.close(GONE, 'Game over'); return; }
    if (role !== 'X' && role !== 'O') { reply(fail(403, 'Spectators can only watch')); return; }

    if (msg.type === 'move') reply(await this.move(role, msg.board, msg.cell));
    else if (msg.type === 'chat') reply(await this.say(role, msg.text));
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
    return { ok: true, state };
  }

  async say(role, text) {
    if (this.game.status !== 'active') return fail(409, 'The game is over');
    const clean = cleanMessage(text);
    if (clean.error) return clean;
    const now = Date.now();
    const recent = (this.recentChats.get(role) || []).filter((t) => now - t < CHAT_BURST_MS);
    if (recent.length >= CHAT_BURST) return fail(429, 'Slow down a little');
    recent.push(now);
    this.recentChats.set(role, recent);

    const last = this.chat[this.chat.length - 1];
    this.chat.push({ id: (last ? last.id : 0) + 1, from: role, text: clean.text, at: new Date(now).toISOString() });
    if (this.chat.length > MAX_CHAT_MESSAGES) this.chat.splice(0, this.chat.length - MAX_CHAT_MESSAGES);
    this.game.lastActivity = now;
    await this.ctx.storage.put({ chat: this.chat, game: this.game });
    // Players only: spectators never get the chat.
    this.broadcast({ type: 'chat', chat: this.chat }, ['X', 'O']);
    return { ok: true, chat: this.chat };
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
    if (!g.players.X.user && !g.players.O.user) return;
    const p = (role) => ({ user: g.players[role].user, name: g.players[role].name, rating: g.players[role].rating ?? null });
    try {
      const result = await accounts(this.env).finishGame({
        code: g.code,
        X: p('X'),
        O: p('O'),
        winner: g.winner,
        reason: g.forfeitedBy ? 'forfeit' : g.drawAgreed ? 'agreed' : g.winner === 'draw' ? 'draw' : 'win',
        rated: isRated(g),
        stakes: g.stakes || null,
        moves: g.moves,
        startedAt: g.createdAt,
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
    await this.afterChange(ws);
  }

  // Deletes the game once it has expired (see the top of this file), or checks again later.
  async alarm() {
    if (!this.game) return;
    const now = Date.now();
    const due = this.deadline(now);
    if (due <= now) await this.purge();
    else await this.ctx.storage.setAlarm(due);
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

  // After anything changes: set when to check for deletion, and update the lobby.
  async afterChange(leaving = null) {
    if (!this.game) return;
    await this.ctx.storage.setAlarm(this.deadline(Date.now(), leaving));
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
    this.lastCode = this.game && this.game.code;
    for (const ws of this.ctx.getWebSockets()) {
      try { ws.close(GONE, 'This game has ended'); } catch {}
    }
    this.game = null;
    this.chat = [];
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

  async fetch() {
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    server.send(JSON.stringify({ type: 'lobby', ...this.list() }));
    return new Response(null, { status: 101, webSocket: client });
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
      kind: 'open', code: g.code, hostName: g.players[g.host].name, hostRole: g.host, hostRating: g.players[g.host].rating ?? null,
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
function refuse(client, server, code, reason) {
  server.accept();
  server.close(code, reason);
  return new Response(null, { status: 101, webSocket: client });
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
  copy.ratingChange = g.ratingChange || null;
  return copy;
}

function stripServerFields(g) {
  const { lastActivity, hostSeenAt, ratingRecorded, resultRecorded, ratingChange, stakes, drawOffer, drawOfferedAt, historyId, ...rest } = structuredClone(g);
  return rest;
}

// Rated: the host left it rated, and both players are signed in. (A game reserved for a friend
// counts as rated from the start.)
function isRated(g) {
  if (g.ratedChoice === false) return false;
  const guest = g.players[otherRole(g.host)];
  return Boolean(g.players[g.host].user && (guest.user || guest.reservedFor));
}

async function roleForToken(g, token) {
  if (typeof token !== 'string' || !token) return null;
  const hash = await sha256(token);
  if (hash === g.players.X.tokenHash) return 'X';
  if (hash === g.players.O.tokenHash) return 'O';
  return null;
}

const otherRole = (role) => (role === 'X' ? 'O' : 'X');
const fail = (status, error) => ({ error, status });

function cleanName(value) {
  const name = typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '';
  if (!name) return fail(400, 'Both player names are required');
  if (name.length > MAX_NAME_LENGTH) return fail(400, `Names can be at most ${MAX_NAME_LENGTH} characters`);
  return { name };
}

function cleanMessage(value) {
  const text = typeof value === 'string' ? value.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim() : '';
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

async function readJson(request) {
  try { return await request.json(); } catch { return {}; }
}

function json(data, status = 200, headers = {}) {
  const { status: _s, ...body } = data || {}; // `status` here is the HTTP status of an error
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers },
  });
}

// ALLOWED_ORIGINS: comma separated; an entry like https://*.example.pages.dev allows its subdomains.
function originAllowed(origin, env) {
  if (/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return true;
  return (env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean).some((allowed) => {
    if (!allowed.includes('*.')) return allowed === origin;
    const [scheme, rest] = allowed.split('*.');
    return origin.startsWith(scheme) && origin.endsWith(`.${rest}`);
  });
}

function corsHeaders(origin, env) {
  if (!originAllowed(origin, env)) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Vary': 'Origin',
  };
}
