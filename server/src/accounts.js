// Accounts, ratings, friends and messages: one Durable Object ("accounts") with its own private
// SQLite database on Cloudflare. Nothing here goes to GitHub.
//
// Tables
//   users     id (the username in lower case), username (as typed), password hash + salt,
//             rating and record (games, wins, losses, draws)
//   sessions  a hash of each sign-in token (the token itself is only ever on the player's device)
//   friends   one row per pair (a < b): 'pending' (requested by `requester`) or 'accepted'
//   messages  messages between friends: text, or an invitation to a game (code)
//   games     every finished game with at least one signed-in player: who played, the result,
//             the rating changes and all the moves, for the game history and replays
//
// Passwords are hashed with PBKDF2-SHA256 (100,000 rounds, the most Workers allow) and a random
// salt per user. This runs here, in the Durable Object, which has a far bigger CPU allowance per
// request than the Worker in front of it.
//
// Live updates: a signed-in page keeps one WebSocket open to this object (/me/live). It gets
//   { type: 'me', user }                       my rating / record changed
//   { type: 'friends', friends, incoming, outgoing }   my friends list changed (requests, online, unread)
//   { type: 'message', message }               a new message to or from me
//
// Ratings are Elo (see rating.js): everyone starts at 1200, and an upset moves more points than an
// expected result.

import { DurableObject } from 'cloudflare:workers';
import { START_RATING, MIN_RATING, stakes as eloStakes, change as eloChange } from './rating.js';
import { AVATAR_IDS, DEFAULT_AVATAR } from '../../site/js/avatars.js';

const HISTORY_PAGE = 20;
const SEARCH_RESULTS = 8;
const SEARCH_BURST = 30;            // at most this many searches...
const SEARCH_BURST_MS = 10 * 1000;  // ...per this long, per user
const PBKDF2_ROUNDS = 100000;
const SESSION_TTL_MS = 365 * 24 * 60 * 60 * 1000;  // a sign-in lasts a year after it was last used
const SESSION_TOUCH_MS = 24 * 60 * 60 * 1000;      // ...noted at most once a day
const MAX_SESSIONS_PER_USER = 20;
const USERNAME_RE = /^[A-Za-z0-9_]{3,20}$/;
const MIN_PASSWORD = 8;
const MAX_PASSWORD = 200;
const MAX_MESSAGE = 500;
const MESSAGE_PAGE = 50;
const MAX_MESSAGES_PER_PAIR = 500;  // older ones are deleted
const MAX_FRIENDS = 200;
const MSG_BURST = 8;                // at most this many messages...
const MSG_BURST_MS = 10 * 1000;     // ...per this long, per user
const LOGIN_FAILS = 8;              // wrong passwords allowed per username / per address...
const LOGIN_FAILS_MS = 15 * 60 * 1000; // ...per this long
const SIGNUPS_PER_HOUR = 10;        // new accounts per address per hour
const LEADERBOARD_SIZE = 25;

export class Accounts extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY, username TEXT NOT NULL, pass TEXT NOT NULL, salt TEXT NOT NULL,
        rating INTEGER NOT NULL, games INTEGER NOT NULL DEFAULT 0, wins INTEGER NOT NULL DEFAULT 0,
        losses INTEGER NOT NULL DEFAULT 0, draws INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS users_rating ON users (rating DESC);
      CREATE TABLE IF NOT EXISTS sessions (
        hash TEXT PRIMARY KEY, user TEXT NOT NULL, created INTEGER NOT NULL, used INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS sessions_user ON sessions (user);
      CREATE TABLE IF NOT EXISTS friends (
        a TEXT NOT NULL, b TEXT NOT NULL, status TEXT NOT NULL, requester TEXT NOT NULL, at INTEGER NOT NULL,
        PRIMARY KEY (a, b)
      );
      CREATE INDEX IF NOT EXISTS friends_b ON friends (b);
      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT, sender TEXT NOT NULL, recipient TEXT NOT NULL,
        body TEXT NOT NULL, code TEXT, at INTEGER NOT NULL, read INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS messages_pair ON messages (sender, recipient, id);
      CREATE INDEX IF NOT EXISTS messages_unread ON messages (recipient, read);
      CREATE TABLE IF NOT EXISTS games (
        id INTEGER PRIMARY KEY AUTOINCREMENT, code TEXT NOT NULL,
        x_id TEXT, o_id TEXT, x_name TEXT NOT NULL, o_name TEXT NOT NULL,
        winner TEXT NOT NULL, reason TEXT NOT NULL, rated INTEGER NOT NULL,
        x_before INTEGER, x_after INTEGER, o_before INTEGER, o_after INTEGER,
        moves TEXT NOT NULL, started INTEGER NOT NULL, ended INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS games_x ON games (x_id, id);
      CREATE INDEX IF NOT EXISTS games_o ON games (o_id, id);
    `);
    // Added later: each player's profile picture (see site/js/avatars.js).
    if (!this.rows('PRAGMA table_info(users)').some((c) => c.name === 'avatar')) {
      this.sql.exec(`ALTER TABLE users ADD COLUMN avatar TEXT NOT NULL DEFAULT '${DEFAULT_AVATAR}'`);
    }
    this.recent = new Map(); // rate limits: key -> times
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  // ---------- signing up, in and out ----------

  async register(username, password, ip) {
    const name = typeof username === 'string' ? username.trim() : '';
    if (!USERNAME_RE.test(name)) return fail(400, 'Usernames are 3 to 20 letters, numbers or _');
    const bad = checkPassword(password);
    if (bad) return bad;
    if (!this.allow(`signup:${ip}`, SIGNUPS_PER_HOUR, 60 * 60 * 1000)) return fail(429, 'Too many new accounts from here. Try again later.');
    const id = name.toLowerCase();
    if (this.row('SELECT id FROM users WHERE id = ?', id)) return fail(409, 'That username is taken');
    const salt = randomHex(16);
    const pass = await hashPassword(password, salt);
    // Checked again after the await: someone else may have taken it meanwhile.
    if (this.row('SELECT id FROM users WHERE id = ?', id)) return fail(409, 'That username is taken');
    this.sql.exec('INSERT INTO users (id, username, pass, salt, rating, created) VALUES (?, ?, ?, ?, ?, ?)',
      id, name, pass, salt, START_RATING, Date.now());
    this.remember(`signup:${ip}`);
    return { token: await this.newSession(id), user: this.publicUser(id) };
  }

  async login(username, password, ip) {
    const id = typeof username === 'string' ? username.trim().toLowerCase() : '';
    if (!id || typeof password !== 'string' || !password) return fail(400, 'Enter your username and password');
    if (!this.allow(`login:${id}`, LOGIN_FAILS, LOGIN_FAILS_MS) || !this.allow(`loginip:${ip}`, LOGIN_FAILS * 3, LOGIN_FAILS_MS)) {
      return fail(429, 'Too many wrong passwords. Wait 15 minutes and try again.');
    }
    const user = this.row('SELECT id, pass, salt FROM users WHERE id = ?', id);
    // Hash even when there's no such user, so both cases take the same time.
    const hash = await hashPassword(password.slice(0, MAX_PASSWORD), user ? user.salt : '00000000000000000000000000000000');
    if (!user || !safeEqual(hash, user.pass)) {
      this.remember(`login:${id}`);
      this.remember(`loginip:${ip}`);
      return fail(401, 'Wrong username or password');
    }
    return { token: await this.newSession(id), user: this.publicUser(id) };
  }

  async logout(token) {
    if (typeof token === 'string' && token) this.sql.exec('DELETE FROM sessions WHERE hash = ?', await sha256(token));
    return { ok: true };
  }

  async changePassword(token, oldPassword, newPassword) {
    const me = await this.auth(token);
    if (!me) return unauthorized();
    const bad = checkPassword(newPassword);
    if (bad) return bad;
    const user = this.row('SELECT pass, salt FROM users WHERE id = ?', me);
    if (typeof oldPassword !== 'string' || !safeEqual(await hashPassword(oldPassword.slice(0, MAX_PASSWORD), user.salt), user.pass)) {
      return fail(401, 'Your current password is wrong');
    }
    const salt = randomHex(16);
    this.sql.exec('UPDATE users SET pass = ?, salt = ? WHERE id = ?', await hashPassword(newPassword, salt), salt, me);
    // Sign out everywhere else.
    this.sql.exec('DELETE FROM sessions WHERE user = ? AND hash != ?', me, await sha256(token));
    return { ok: true };
  }

  // Deletes the account, its sign-ins, friendships and messages. The rating is gone for good.
  async deleteAccount(token, password) {
    const me = await this.auth(token);
    if (!me) return unauthorized();
    const user = this.row('SELECT pass, salt FROM users WHERE id = ?', me);
    if (typeof password !== 'string' || !safeEqual(await hashPassword(password.slice(0, MAX_PASSWORD), user.salt), user.pass)) {
      return fail(401, 'Wrong password');
    }
    const friends = this.friendIds(me);
    this.sql.exec('DELETE FROM users WHERE id = ?', me);
    this.sql.exec('DELETE FROM sessions WHERE user = ?', me);
    this.sql.exec('DELETE FROM friends WHERE a = ? OR b = ?', me, me);
    this.sql.exec('DELETE FROM messages WHERE sender = ? OR recipient = ?', me, me);
    // Your games leave your history. The other player keeps theirs (with your name on it).
    this.sql.exec('UPDATE games SET x_id = NULL WHERE x_id = ?', me);
    this.sql.exec('UPDATE games SET o_id = NULL WHERE o_id = ?', me);
    this.sql.exec('DELETE FROM games WHERE x_id IS NULL AND o_id IS NULL');
    for (const ws of this.ctx.getWebSockets(me)) {
      try { ws.close(4401, 'Account deleted'); } catch {}
    }
    for (const f of friends) this.pushFriends(f);
    return { deleted: true };
  }

  async newSession(id) {
    const token = randomHex(24);
    const now = Date.now();
    this.sql.exec('INSERT INTO sessions (hash, user, created, used) VALUES (?, ?, ?, ?)', await sha256(token), id, now, now);
    // Keep only the most recent sign-ins.
    this.sql.exec(`DELETE FROM sessions WHERE user = ? AND hash NOT IN
      (SELECT hash FROM sessions WHERE user = ? ORDER BY used DESC LIMIT ?)`, id, id, MAX_SESSIONS_PER_USER);
    return token;
  }

  // token -> the user's id, or null.
  async auth(token) {
    if (typeof token !== 'string' || !/^[0-9a-f]{48}$/.test(token)) return null;
    const hash = await sha256(token);
    const s = this.row('SELECT user, used FROM sessions WHERE hash = ?', hash);
    if (!s) return null;
    const now = Date.now();
    if (now - s.used > SESSION_TTL_MS) {
      this.sql.exec('DELETE FROM sessions WHERE hash = ?', hash);
      return null;
    }
    if (now - s.used > SESSION_TOUCH_MS) this.sql.exec('UPDATE sessions SET used = ? WHERE hash = ?', now, hash);
    return s.user;
  }

  // For games: who is signed in with this token -> { username, rating } or null.
  async whoIs(token) {
    const id = await this.auth(token);
    return id ? this.publicUser(id) : null;
  }

  async me(token) {
    const id = await this.auth(token);
    if (!id) return unauthorized();
    return { user: this.publicUser(id) };
  }

  async profile(username) {
    const user = this.publicUser(String(username || '').toLowerCase());
    return user ? { user } : fail(404, 'No player with that username');
  }

  leaderboard() {
    const users = this.rows(`SELECT id FROM users WHERE games > 0 ORDER BY rating DESC, games DESC LIMIT ?`, LEADERBOARD_SIZE)
      .map((r) => this.publicUser(r.id));
    return { users };
  }

  publicUser(id) {
    const u = this.row('SELECT username, rating, games, wins, losses, draws, avatar FROM users WHERE id = ?', id);
    return u || null;
  }

  // Pick a profile picture (one of AVATAR_IDS).
  async setAvatar(token, avatar) {
    const me = await this.auth(token);
    if (!me) return unauthorized();
    if (!AVATAR_IDS.includes(avatar)) return fail(400, 'Pick one of the pictures');
    this.sql.exec('UPDATE users SET avatar = ? WHERE id = ?', avatar, me);
    const user = this.publicUser(me);
    this.push(me, { type: 'me', user });
    for (const f of this.friendIds(me)) this.pushFriends(f);
    for (const r of this.rows("SELECT a, b FROM friends WHERE (a = ? OR b = ?) AND status = 'pending'", me, me)) {
      this.pushFriends(r.a === me ? r.b : r.a);
    }
    return { user };
  }

  // Players whose username starts with `query` (as you type in "Add a friend"), with how each is
  // related to me: 'friend', 'requested' (I asked), 'incoming' (they asked) or null.
  async search(token, query) {
    const me = await this.auth(token);
    if (!me) return unauthorized();
    const q = String(query || '').trim().toLowerCase();
    if (!q) return { users: [] };
    if (!/^[a-z0-9_]{1,20}$/.test(q)) return { users: [] }; // can't match any username
    if (!this.allow(`search:${me}`, SEARCH_BURST, SEARCH_BURST_MS)) return fail(429, 'Slow down a little');
    this.remember(`search:${me}`);
    // Usernames are a-z, 0-9 and _ in lower case, all below '~' (0x7e): a range scan on the key.
    const rows = this.rows('SELECT id FROM users WHERE id >= ? AND id < ? AND id != ? ORDER BY id LIMIT ?',
      q, `${q}~`, me, SEARCH_RESULTS);
    const users = rows.map(({ id }) => {
      const [a, b] = pair(me, id);
      const link = this.row('SELECT status, requester FROM friends WHERE a = ? AND b = ?', a, b);
      const relation = !link ? null : link.status === 'accepted' ? 'friend' : link.requester === me ? 'requested' : 'incoming';
      return { ...this.publicUser(id), relation };
    });
    return { users };
  }

  // ---------- finished games: ratings and history ----------

  // A game with at least one signed-in player ended (called by the game, once).
  // game: { code, X: { user, name, rating }, O: {...}, winner: 'X' | 'O' | 'draw',
  //         reason: 'win' | 'draw' | 'agreed' | 'forfeit', rated, stakes, moves, startedAt }
  // If it's rated, both ratings move by the stakes shown during the game. The game is saved to
  // both players' histories.
  // -> { id, ratingChange: { X: { before, after }, O: {...} } | null }
  finishGame(game) {
    const account = (p) => (p?.user ? this.row('SELECT id, rating FROM users WHERE id = ?', String(p.user).toLowerCase()) : null);
    const xu = account(game.X);
    const ou = account(game.O);
    let ratingChange = null;
    if (game.rated && xu && ou && xu.id !== ou.id) {
      const stakes = game.stakes || eloStakes(game.X.rating ?? xu.rating, game.O.rating ?? ou.rating);
      const after = {
        X: Math.max(MIN_RATING, xu.rating + eloChange(stakes, 'X', game.winner)),
        O: Math.max(MIN_RATING, ou.rating + eloChange(stakes, 'O', game.winner)),
      };
      const col = (role) => (game.winner === 'draw' ? 'draws' : game.winner === role ? 'wins' : 'losses');
      this.sql.exec(`UPDATE users SET rating = ?, games = games + 1, ${col('X')} = ${col('X')} + 1 WHERE id = ?`, after.X, xu.id);
      this.sql.exec(`UPDATE users SET rating = ?, games = games + 1, ${col('O')} = ${col('O')} + 1 WHERE id = ?`, after.O, ou.id);
      ratingChange = { X: { before: xu.rating, after: after.X }, O: { before: ou.rating, after: after.O } };
      for (const id of [xu.id, ou.id]) {
        this.push(id, { type: 'me', user: this.publicUser(id) });
        for (const f of this.friendIds(id)) this.pushFriends(f);
      }
    }
    if (!xu && !ou) return { id: null, ratingChange };
    this.sql.exec(`INSERT INTO games (code, x_id, o_id, x_name, o_name, winner, reason, rated,
        x_before, x_after, o_before, o_after, moves, started, ended)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      String(game.code), xu?.id ?? null, ou?.id ?? null, String(game.X.name || 'X'), String(game.O.name || 'O'),
      game.winner, game.reason, ratingChange ? 1 : 0,
      ratingChange ? ratingChange.X.before : (xu ? xu.rating : null), ratingChange ? ratingChange.X.after : null,
      ratingChange ? ratingChange.O.before : (ou ? ou.rating : null), ratingChange ? ratingChange.O.after : null,
      JSON.stringify((game.moves || []).map((m) => [m.board, m.cell])),
      Date.parse(game.startedAt) || Date.now(), Date.now());
    const id = this.row('SELECT last_insert_rowid() AS id').id;
    for (const u of [xu, ou]) if (u) this.push(u.id, { type: 'history' });
    return { id, ratingChange };
  }

  // My finished games, newest first, a page at a time (`before`: a game id).
  async history(token, before) {
    const me = await this.auth(token);
    if (!me) return unauthorized();
    const beforeId = Number.isInteger(Number(before)) && Number(before) > 0 ? Number(before) : Number.MAX_SAFE_INTEGER;
    const rows = this.rows(`SELECT * FROM games WHERE (x_id = ? OR o_id = ?) AND id < ? ORDER BY id DESC LIMIT ?`,
      me, me, beforeId, HISTORY_PAGE + 1);
    return { games: rows.slice(0, HISTORY_PAGE).map((r) => this.publicGame(r, me, false)), hasMore: rows.length > HISTORY_PAGE };
  }

  // One of my games, with its moves.
  async historyGame(token, id) {
    const me = await this.auth(token);
    if (!me) return unauthorized();
    const r = this.row('SELECT * FROM games WHERE id = ? AND (x_id = ? OR o_id = ?)', Number(id) || 0, me, me);
    return r ? { game: this.publicGame(r, me, true) } : fail(404, 'No such game in your history');
  }

  publicGame(r, me, withMoves) {
    const moves = JSON.parse(r.moves);
    const player = (id, name, before, after) => ({ name, account: Boolean(id), rating: before, ratingAfter: after });
    const game = {
      id: r.id,
      code: r.code,
      you: r.x_id === me ? 'X' : 'O',
      X: player(r.x_id, r.x_name, r.x_before, r.x_after),
      O: player(r.o_id, r.o_name, r.o_before, r.o_after),
      winner: r.winner,
      reason: r.reason,
      rated: Boolean(r.rated),
      moveCount: moves.length,
      startedAt: new Date(r.started).toISOString(),
      endedAt: new Date(r.ended).toISOString(),
    };
    if (withMoves) game.moves = moves.map(([board, cell]) => ({ board, cell }));
    return game;
  }

  // ---------- friends ----------

  async friends(token) {
    const me = await this.auth(token);
    if (!me) return unauthorized();
    return this.friendList(me);
  }

  friendList(me) {
    const rows = this.rows('SELECT a, b, status, requester FROM friends WHERE a = ? OR b = ?', me, me);
    const friends = [];
    const incoming = [];
    const outgoing = [];
    for (const r of rows) {
      const other = r.a === me ? r.b : r.a;
      const user = this.publicUser(other);
      if (!user) continue;
      if (r.status === 'accepted') {
        const unread = this.row('SELECT COUNT(*) AS n FROM messages WHERE sender = ? AND recipient = ? AND read = 0', other, me).n;
        friends.push({ ...user, online: this.online(other), unread });
      } else if (r.requester === me) outgoing.push(user);
      else incoming.push(user);
    }
    const byName = (p, q) => p.username.localeCompare(q.username, undefined, { sensitivity: 'base' });
    friends.sort((p, q) => (q.online - p.online) || (q.unread > 0) - (p.unread > 0) || byName(p, q));
    incoming.sort(byName);
    outgoing.sort(byName);
    return { friends, incoming, outgoing };
  }

  // Ask someone to be friends, or accept their request if they already asked.
  async addFriend(token, username) {
    const me = await this.auth(token);
    if (!me) return unauthorized();
    const other = String(username || '').trim().toLowerCase();
    if (!other) return fail(400, 'Enter a username');
    if (other === me) return fail(400, "That's you!");
    if (!this.publicUser(other)) return fail(404, 'No player with that username');
    const [a, b] = pair(me, other);
    const existing = this.row('SELECT status, requester FROM friends WHERE a = ? AND b = ?', a, b);
    if (existing?.status === 'accepted') return fail(409, 'You are already friends');
    if (existing?.requester === me) return fail(409, 'You already asked. Waiting for them to accept.');
    if (existing) {
      this.sql.exec("UPDATE friends SET status = 'accepted', at = ? WHERE a = ? AND b = ?", Date.now(), a, b);
    } else {
      if (this.row("SELECT COUNT(*) AS n FROM friends WHERE a = ? OR b = ?", me, me).n >= MAX_FRIENDS) {
        return fail(409, `You can have at most ${MAX_FRIENDS} friends and requests`);
      }
      this.sql.exec("INSERT INTO friends (a, b, status, requester, at) VALUES (?, ?, 'pending', ?, ?)", a, b, me, Date.now());
    }
    this.pushFriends(other);
    return this.friendList(me);
  }

  // Remove a friend, decline their request or cancel mine. Removing a friend also deletes the
  // messages between you.
  async removeFriend(token, username) {
    const me = await this.auth(token);
    if (!me) return unauthorized();
    const other = String(username || '').trim().toLowerCase();
    const [a, b] = pair(me, other);
    this.sql.exec('DELETE FROM friends WHERE a = ? AND b = ?', a, b);
    this.sql.exec('DELETE FROM messages WHERE (sender = ? AND recipient = ?) OR (sender = ? AND recipient = ?)', me, other, other, me);
    this.pushFriends(other);
    return this.friendList(me);
  }

  areFriends(x, y) {
    const [a, b] = pair(String(x).toLowerCase(), String(y).toLowerCase());
    return Boolean(this.row("SELECT 1 AS yes FROM friends WHERE a = ? AND b = ? AND status = 'accepted'", a, b));
  }

  friendIds(me) {
    return this.rows("SELECT a, b FROM friends WHERE (a = ? OR b = ?) AND status = 'accepted'", me, me)
      .map((r) => (r.a === me ? r.b : r.a));
  }

  // ---------- messages ----------

  // The conversation with a friend, newest last. `before`: a message id, for older pages.
  async messages(token, username, before) {
    const me = await this.auth(token);
    if (!me) return unauthorized();
    const other = String(username || '').toLowerCase();
    if (!this.areFriends(me, other)) return fail(403, 'You can only message friends');
    const beforeId = Number.isInteger(Number(before)) && Number(before) > 0 ? Number(before) : Number.MAX_SAFE_INTEGER;
    const rows = this.rows(`SELECT id, sender, recipient, body, code, at, read FROM messages
      WHERE ((sender = ? AND recipient = ?) OR (sender = ? AND recipient = ?)) AND id < ?
      ORDER BY id DESC LIMIT ?`, me, other, other, me, beforeId, MESSAGE_PAGE + 1);
    const hasMore = rows.length > MESSAGE_PAGE;
    return { messages: rows.slice(0, MESSAGE_PAGE).reverse().map((m) => this.publicMessage(m)), hasMore };
  }

  async sendMessage(token, username, text) {
    const me = await this.auth(token);
    if (!me) return unauthorized();
    const clean = typeof text === 'string' ? text.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim() : '';
    if (!clean) return fail(400, 'Type a message first');
    if (clean.length > MAX_MESSAGE) return fail(400, `Messages can be at most ${MAX_MESSAGE} characters`);
    return this.deliver(me, String(username || '').toLowerCase(), clean, null);
  }

  // From the Worker, after it made a game for `from` to play `to`.
  invite(from, to, code) {
    return this.deliver(String(from).toLowerCase(), String(to).toLowerCase(), 'Invited you to a game', code);
  }

  deliver(me, other, body, code) {
    if (!this.areFriends(me, other)) return fail(403, 'You can only message friends');
    if (!this.allow(`msg:${me}`, MSG_BURST, MSG_BURST_MS)) return fail(429, 'Slow down a little');
    this.remember(`msg:${me}`);
    const at = Date.now();
    this.sql.exec('INSERT INTO messages (sender, recipient, body, code, at) VALUES (?, ?, ?, ?, ?)', me, other, body, code, at);
    const id = this.row('SELECT last_insert_rowid() AS id').id;
    // Keep each conversation to the latest MAX_MESSAGES_PER_PAIR.
    this.sql.exec(`DELETE FROM messages WHERE ((sender = ? AND recipient = ?) OR (sender = ? AND recipient = ?)) AND id <=
      (SELECT id FROM messages WHERE (sender = ? AND recipient = ?) OR (sender = ? AND recipient = ?) ORDER BY id DESC LIMIT 1 OFFSET ?)`,
      me, other, other, me, me, other, other, me, MAX_MESSAGES_PER_PAIR);
    const message = this.publicMessage({ id, sender: me, recipient: other, body, code, at, read: 0 });
    this.push(me, { type: 'message', message });
    this.push(other, { type: 'message', message });
    this.pushFriends(other); // their unread count
    return { message };
  }

  async markRead(token, username) {
    const me = await this.auth(token);
    if (!me) return unauthorized();
    const other = String(username || '').toLowerCase();
    this.sql.exec('UPDATE messages SET read = 1 WHERE sender = ? AND recipient = ? AND read = 0', other, me);
    this.pushFriends(me);
    return { ok: true };
  }

  publicMessage(m) {
    const name = (id) => this.row('SELECT username FROM users WHERE id = ?', id)?.username || id;
    return { id: m.id, from: name(m.sender), to: name(m.recipient), text: m.body, code: m.code || null, at: new Date(m.at).toISOString(), read: Boolean(m.read) };
  }

  // ---------- live connection ----------

  async fetch(request) {
    const url = new URL(request.url);
    const [client, server] = Object.values(new WebSocketPair());
    const me = await this.auth(url.searchParams.get('token'));
    if (!me) {
      server.accept();
      server.close(4401, 'Not signed in');
      return new Response(null, { status: 101, webSocket: client });
    }
    const wasOnline = this.online(me);
    this.ctx.acceptWebSocket(server, [me]);
    server.serializeAttachment({ user: me });
    server.send(JSON.stringify({ type: 'me', user: this.publicUser(me) }));
    server.send(JSON.stringify({ type: 'friends', ...this.friendList(me) }));
    if (!wasOnline) for (const f of this.friendIds(me)) this.pushFriends(f);
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage() {}

  async webSocketClose(ws, code) {
    try { ws.close(code === 1005 || code === 1006 ? 1000 : code, 'Bye'); } catch {}
    this.socketGone(ws);
  }

  async webSocketError(ws) {
    this.socketGone(ws);
  }

  socketGone(ws) {
    const me = (ws.deserializeAttachment() || {}).user;
    if (!me || this.online(me, ws)) return;
    for (const f of this.friendIds(me)) this.pushFriends(f);
  }

  online(id, leaving = null) {
    return this.ctx.getWebSockets(id).some((ws) => ws !== leaving && ws.readyState === WebSocket.OPEN);
  }

  push(id, message) {
    const text = JSON.stringify(message);
    for (const ws of this.ctx.getWebSockets(id)) {
      try { ws.send(text); } catch {}
    }
  }

  pushFriends(id) {
    if (!this.online(id) || !this.publicUser(id)) return;
    this.push(id, { type: 'friends', ...this.friendList(id) });
  }

  // ---------- helpers ----------

  row(query, ...args) {
    return this.sql.exec(query, ...args).toArray()[0] || null;
  }

  rows(query, ...args) {
    return this.sql.exec(query, ...args).toArray();
  }

  // Rate limits, kept in memory (they reset if the object restarts, which is fine).
  allow(key, max, windowMs) {
    const now = Date.now();
    const times = (this.recent.get(key) || []).filter((t) => now - t < windowMs);
    if (times.length) this.recent.set(key, times); else this.recent.delete(key);
    return times.length < max;
  }

  remember(key) {
    const list = this.recent.get(key) || [];
    list.push(Date.now());
    this.recent.set(key, list);
    if (this.recent.size > 5000) {
      // Forget the oldest keys rather than grow without limit.
      for (const k of [...this.recent.keys()].slice(0, 1000)) this.recent.delete(k);
    }
  }
}

function checkPassword(password) {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD) return fail(400, `Passwords need at least ${MIN_PASSWORD} characters`);
  if (password.length > MAX_PASSWORD) return fail(400, `Passwords can be at most ${MAX_PASSWORD} characters`);
  return null;
}

const pair = (x, y) => (x < y ? [x, y] : [y, x]);
const fail = (status, error) => ({ error, status });
const unauthorized = () => fail(401, 'Please sign in again');

async function hashPassword(password, saltHex) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: hexToBytes(saltHex), iterations: PBKDF2_ROUNDS }, key, 256);
  return bytesToHex(new Uint8Array(bits));
}

function safeEqual(a, b) {
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  if (x.length !== y.length) return false;
  return crypto.subtle.timingSafeEqual(x, y);
}

async function sha256(text) {
  return bytesToHex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))));
}

function randomHex(bytes) {
  return bytesToHex(crypto.getRandomValues(new Uint8Array(bytes)));
}

const bytesToHex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
const hexToBytes = (hex) => new Uint8Array(hex.match(/../g).map((h) => parseInt(h, 16)));
