// Accounts, ratings, friends, messages and game history: one Durable Object ("accounts") with its
// own private SQLite database on Cloudflare. Nothing here goes to GitHub.
//
// Tables
//   users     id (the username in lower case), username (as typed), password hash + salt + algo,
//             rating and record (games, wins, losses, draws), profile picture, and `skeleton`:
//             what the name looks like (rules.js), so nobody can take a look-alike of it
//   sessions  a SHA-256 hash of each sign-in token (the token itself is only ever on the device)
//   friends   one row per pair (a < b): 'pending' (requested by `requester`) or 'accepted'
//   blocks    who has blocked whom: blocked players can't send requests, find you, or join your games
//   messages  messages between friends: text, or an invitation to a game (code)
//   games     every finished game with at least one signed-in player: who played, the result,
//             the rating changes and all the moves, for the game history and replays
//   push_subs devices that asked for notifications (a push-service address and that device's
//             public keys), each tied to the sign-in that asked: logging out stops them
//   limits    rate-limit counters that survive restarts (keys use a keyed hash of an IP address,
//             never the address itself)
//   meta      this object's own secrets (the key for those IP hashes, the push signing key)
//
// Passwords: PBKDF2-HMAC-SHA256 with a random 16-byte salt per user. Workers allow at most 100,000
// rounds per call, so algo 2 chains six calls (600,000 rounds, OWASP's current recommendation for
// PBKDF2-SHA256). Older algo 1 hashes (100,000 rounds) are upgraded the next time that player logs
// in. Hashing runs here, in the Durable Object, which has a far bigger CPU allowance per request
// than the Worker in front of it. Comparisons are constant-time, and an unknown username costs
// the same time as a wrong password.
//
// Sign-ins: a random 192-bit token, stored only as a hash. It expires after 90 days unused (and a
// year at most), changing your password logs out your other devices, and "Log out everywhere"
// ends them all.
//
// Live updates: a signed-in page keeps one WebSocket open to this object (/me/live). It gets
//   { type: 'me', user }                                       my rating / record / picture changed
//   { type: 'friends', friends, incoming, outgoing, blocked }  my friends list changed
//   { type: 'message', message }                               a new message to or from me
//   { type: 'history' }                                        one of my games was saved
//   { type: 'typing', from, typing }                           a friend started or stopped typing to me
// and sends { type: 'typing', to, typing } while I type a message to a friend.
//
// Ratings are Elo (see rating.js): everyone starts at 1200, and an upset moves more points than an
// expected result.

import { DurableObject } from 'cloudflare:workers';
import { START_RATING, MIN_RATING, stakes as eloStakes, change as eloChange } from './rating.js';
import { AVATAR_IDS, DEFAULT_AVATAR } from '../../site/js/avatars.js';
import { checkPassword, USERNAME_RE, isReservedUsername, MAX_PASSWORD, nameSkeleton } from './passwords.js';
import { cleanSubscription, makeVapidKeys, sendPush } from './webpush.js';

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const HISTORY_PAGE = 20;
const SEARCH_RESULTS = 8;
const PBKDF2_ROUNDS = 100000;            // the most Workers allow per call
const PBKDF2_CHAIN = 6;                  // algo 2: 6 × 100,000 = 600,000 rounds
const CURRENT_ALGO = 2;
const SESSION_IDLE_MS = 90 * DAY;        // a sign-in ends after 90 days unused...
const SESSION_MAX_MS = 365 * DAY;        // ...and after a year in any case
const SESSION_TOUCH_MS = DAY;            // "last used" is noted at most once a day
const MAX_SESSIONS_PER_USER = 20;
const MAX_MESSAGE = 500;
const MESSAGE_PAGE = 50;
const MAX_MESSAGES_PER_PAIR = 500;       // older ones are deleted
const MAX_FRIENDS = 200;
const MAX_BLOCKS = 500;
const LEADERBOARD_SIZE = 25;
const RATED_PER_PAIR_PER_DAY = 5;        // more rated games than this between two players: unrated
const CLEANUP_EVERY_MS = 6 * HOUR;
const MAX_PUSH_DEVICES = 10;             // per player; the oldest are dropped
const PUSH_SUBJECT = 'https://ultimate-ttt.mkoinvent.com'; // who push services can contact about our pushes

// Rate limits: [how many, per how long]. "Persistent" ones are kept in SQLite and survive
// restarts and deploys; short bursts are kept in memory.
const LIMITS = {
  loginPerUser: [8, 15 * MINUTE],        // wrong passwords per username
  loginPerIp: [24, 15 * MINUTE],         // wrong passwords per address
  signupPerIp: [5, HOUR],                // new accounts per address
  signupPerIpDay: [15, DAY],
  signupAll: [300, HOUR],                // new accounts in total (a flood of fake accounts)
  friendRequests: [30, HOUR],            // friend requests sent per player
  passwordChecks: [10, 15 * MINUTE],     // wrong current passwords (change password, delete account)
};
const BURSTS = {
  message: [8, 10 * 1000],               // messages per player
  search: [30, 10 * 1000],               // searches per player
  export: [5, HOUR],                     // data downloads per player
  typing: [30, 10 * 1000],               // "typing…" signals per player
};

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
      CREATE TABLE IF NOT EXISTS blocks (
        blocker TEXT NOT NULL, blocked TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (blocker, blocked)
      );
      CREATE INDEX IF NOT EXISTS blocks_blocked ON blocks (blocked);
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
      CREATE TABLE IF NOT EXISTS limits (key TEXT NOT NULL, at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS limits_key ON limits (key, at);
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS push_subs (
        endpoint TEXT PRIMARY KEY, user TEXT NOT NULL, session TEXT NOT NULL,
        p256dh TEXT NOT NULL, auth TEXT NOT NULL, created INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS push_subs_user ON push_subs (user);
    `);
    // Columns added after the first version.
    const columns = this.rows('PRAGMA table_info(users)').map((c) => c.name);
    if (!columns.includes('avatar')) this.sql.exec(`ALTER TABLE users ADD COLUMN avatar TEXT NOT NULL DEFAULT '${DEFAULT_AVATAR}'`);
    if (!columns.includes('algo')) this.sql.exec('ALTER TABLE users ADD COLUMN algo INTEGER NOT NULL DEFAULT 1');
    if (!columns.includes('skeleton')) {
      this.sql.exec('ALTER TABLE users ADD COLUMN skeleton TEXT');
      for (const r of this.rows('SELECT id FROM users')) this.sql.exec('UPDATE users SET skeleton = ? WHERE id = ?', nameSkeleton(r.id), r.id);
    }
    this.sql.exec('CREATE INDEX IF NOT EXISTS users_skeleton ON users (skeleton)');
    // A secret key for hashing IP addresses in rate limits, made once.
    if (!this.row("SELECT value FROM meta WHERE key = 'ipKey'")) {
      this.sql.exec("INSERT INTO meta (key, value) VALUES ('ipKey', ?)", randomHex(32));
    }
    this.ipKey = this.row("SELECT value FROM meta WHERE key = 'ipKey'").value;
    this.bursts = new Map(); // short rate limits, in memory: key -> times
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
    ctx.blockConcurrencyWhile(async () => {
      if (!(await ctx.storage.getAlarm())) await ctx.storage.setAlarm(Date.now() + CLEANUP_EVERY_MS);
      // The key that signs our notifications, made once. Its private half never leaves here.
      if (!this.row("SELECT value FROM meta WHERE key = 'vapid'")) {
        this.sql.exec("INSERT INTO meta (key, value) VALUES ('vapid', ?)", JSON.stringify(await makeVapidKeys()));
      }
      this.vapid = JSON.parse(this.row("SELECT value FROM meta WHERE key = 'vapid'").value);
    });
  }

  // Housekeeping every few hours: forget expired sign-ins and old rate-limit counters.
  async alarm() {
    const now = Date.now();
    this.sql.exec('DELETE FROM sessions WHERE used < ? OR created < ?', now - SESSION_IDLE_MS, now - SESSION_MAX_MS);
    this.sql.exec('DELETE FROM limits WHERE at < ?', now - DAY);
    this.sql.exec('DELETE FROM push_subs WHERE session NOT IN (SELECT hash FROM sessions)');
    await this.ctx.storage.setAlarm(now + CLEANUP_EVERY_MS);
  }

  // ---------- signing up, in and out ----------

  // avatar: the profile picture picked while signing up (optional, one of AVATAR_IDS).
  async register(username, password, ip, avatar) {
    const name = typeof username === 'string' ? username.trim() : '';
    if (!USERNAME_RE.test(name)) return fail(400, 'Usernames are 3 to 20 letters, numbers or _');
    if (isReservedUsername(name)) return fail(400, 'That username is reserved. Pick another one.');
    const picture = AVATAR_IDS.includes(avatar) ? avatar : DEFAULT_AVATAR;
    const bad = checkPassword(password, name);
    if (bad) return bad;
    const ipKey = await this.ipHash(ip);
    if (!this.allowed(`signup:${ipKey}`, LIMITS.signupPerIp) || !this.allowed(`signupday:${ipKey}`, LIMITS.signupPerIpDay)
      || !this.allowed('signup:all', LIMITS.signupAll)) {
      return fail(429, 'Too many new accounts right now. Try again later.');
    }
    const id = name.toLowerCase();
    const taken = () => this.takenProblem(id);
    if (taken()) return taken();
    const salt = randomHex(16);
    const pass = await hashPassword(password, salt, CURRENT_ALGO);
    // Checked again after the await: someone else may have taken it meanwhile.
    if (taken()) return taken();
    this.sql.exec('INSERT INTO users (id, username, pass, salt, algo, rating, created, avatar, skeleton) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      id, name, pass, salt, CURRENT_ALGO, START_RATING, Date.now(), picture, nameSkeleton(id));
    this.count(`signup:${ipKey}`);
    this.count(`signupday:${ipKey}`);
    this.count('signup:all');
    return { token: await this.newSession(id), user: this.publicUser(id) };
  }

  // A new username that's taken, or looks like one that is (m1ke and mike): why it can't be used.
  takenProblem(id) {
    if (this.row('SELECT id FROM users WHERE id = ?', id)) return fail(409, 'That username is taken');
    const like = this.lookalike(id);
    if (like) return fail(409, `That username looks too much like ${like}, another player's. Pick another one.`);
    return null;
  }

  // The username of an account whose name looks like `name` (see nameSkeleton), or null.
  lookalike(name) {
    const skeleton = nameSkeleton(name);
    if (!skeleton) return null;
    return this.row('SELECT username FROM users WHERE skeleton = ? LIMIT 1', skeleton)?.username || null;
  }

  async login(username, password, ip) {
    const id = typeof username === 'string' ? username.trim().toLowerCase() : '';
    if (!id || typeof password !== 'string' || !password) return fail(400, 'Enter your username and password');
    const ipKey = await this.ipHash(ip);
    if (!this.allowed(`login:${id}`, LIMITS.loginPerUser) || !this.allowed(`loginip:${ipKey}`, LIMITS.loginPerIp)) {
      return fail(429, 'Too many wrong passwords. Wait 15 minutes and try again.');
    }
    const ok = await this.checkUserPassword(id, password);
    if (!ok) {
      this.count(`login:${id}`);
      this.count(`loginip:${ipKey}`);
      return fail(401, 'Wrong username or password');
    }
    return { token: await this.newSession(id), user: this.publicUser(id) };
  }

  // Is this the user's password? Same work whether or not the user exists. A correct password
  // stored with an older algorithm is re-hashed with the current one.
  async checkUserPassword(id, password) {
    const user = this.row('SELECT id, pass, salt, algo FROM users WHERE id = ?', id);
    const pw = String(password).slice(0, MAX_PASSWORD);
    const hash = await hashPassword(pw, user ? user.salt : DUMMY_SALT, user ? user.algo : CURRENT_ALGO);
    if (!user || !safeEqual(hash, user.pass)) return false;
    if (user.algo !== CURRENT_ALGO) {
      const salt = randomHex(16);
      this.sql.exec('UPDATE users SET pass = ?, salt = ?, algo = ? WHERE id = ?', await hashPassword(pw, salt, CURRENT_ALGO), salt, CURRENT_ALGO, id);
    }
    return true;
  }

  async logout(token) {
    if (typeof token === 'string' && token) {
      const hash = await sha256(token);
      this.sql.exec('DELETE FROM sessions WHERE hash = ?', hash);
      this.sql.exec('DELETE FROM push_subs WHERE session = ?', hash);
    }
    return { ok: true };
  }

  // End every sign-in of this account (on every device), including this one.
  async logoutEverywhere(token) {
    const me = await this.auth(token);
    if (!me) return unauthorized();
    this.sql.exec('DELETE FROM sessions WHERE user = ?', me);
    this.sql.exec('DELETE FROM push_subs WHERE user = ?', me);
    for (const ws of this.ctx.getWebSockets(me)) {
      try { ws.close(4401, 'Logged out'); } catch {}
    }
    return { ok: true };
  }

  async changePassword(token, oldPassword, newPassword) {
    const me = await this.auth(token);
    if (!me) return unauthorized();
    if (!this.allowed(`pwcheck:${me}`, LIMITS.passwordChecks)) return fail(429, 'Too many wrong passwords. Wait 15 minutes and try again.');
    const username = this.publicUser(me).username;
    const bad = checkPassword(newPassword, username);
    if (bad) return bad;
    if (typeof oldPassword !== 'string' || !(await this.checkUserPassword(me, oldPassword))) {
      this.count(`pwcheck:${me}`);
      return fail(401, 'Your current password is wrong');
    }
    if (oldPassword === newPassword) return fail(400, "That's the same as your current password");
    const salt = randomHex(16);
    this.sql.exec('UPDATE users SET pass = ?, salt = ?, algo = ? WHERE id = ?', await hashPassword(newPassword, salt, CURRENT_ALGO), salt, CURRENT_ALGO, me);
    // Log out everywhere else.
    const keep = await sha256(token);
    this.sql.exec('DELETE FROM sessions WHERE user = ? AND hash != ?', me, keep);
    return { ok: true };
  }

  // Deletes the account, its sign-ins, friendships, blocks and messages. Its games leave its
  // history; the other player keeps their copy. The rating is gone for good.
  async deleteAccount(token, password) {
    const me = await this.auth(token);
    if (!me) return unauthorized();
    if (!this.allowed(`pwcheck:${me}`, LIMITS.passwordChecks)) return fail(429, 'Too many wrong passwords. Wait 15 minutes and try again.');
    if (typeof password !== 'string' || !(await this.checkUserPassword(me, password))) {
      this.count(`pwcheck:${me}`);
      return fail(401, 'Wrong password');
    }
    const friends = this.friendIds(me);
    const pending = this.rows("SELECT a, b FROM friends WHERE (a = ? OR b = ?) AND status = 'pending'", me, me).map((r) => (r.a === me ? r.b : r.a));
    const blockedMe = this.rows('SELECT blocker FROM blocks WHERE blocked = ?', me).map((r) => r.blocker);
    this.sql.exec('DELETE FROM users WHERE id = ?', me);
    this.sql.exec('DELETE FROM sessions WHERE user = ?', me);
    this.sql.exec('DELETE FROM push_subs WHERE user = ?', me);
    this.sql.exec('DELETE FROM friends WHERE a = ? OR b = ?', me, me);
    this.sql.exec('DELETE FROM blocks WHERE blocker = ? OR blocked = ?', me, me);
    this.sql.exec('DELETE FROM messages WHERE sender = ? OR recipient = ?', me, me);
    this.sql.exec('UPDATE games SET x_id = NULL WHERE x_id = ?', me);
    this.sql.exec('UPDATE games SET o_id = NULL WHERE o_id = ?', me);
    this.sql.exec('DELETE FROM games WHERE x_id IS NULL AND o_id IS NULL');
    this.sql.exec('DELETE FROM limits WHERE key = ? OR key = ? OR key = ?', `login:${me}`, `pwcheck:${me}`, `friendreq:${me}`);
    for (const ws of this.ctx.getWebSockets(me)) {
      try { ws.close(4401, 'Account deleted'); } catch {}
    }
    for (const f of new Set([...friends, ...pending, ...blockedMe])) this.pushFriends(f);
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
    const s = this.row('SELECT user, created, used FROM sessions WHERE hash = ?', hash);
    if (!s) return null;
    const now = Date.now();
    if (now - s.used > SESSION_IDLE_MS || now - s.created > SESSION_MAX_MS) {
      this.sql.exec('DELETE FROM sessions WHERE hash = ?', hash);
      return null;
    }
    if (now - s.used > SESSION_TOUCH_MS) this.sql.exec('UPDATE sessions SET used = ? WHERE hash = ?', now, hash);
    return s.user;
  }

  // For games: who is signed in with this token -> public user, or null.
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
    for (const r of this.rows('SELECT a, b FROM friends WHERE a = ? OR b = ?', me, me)) this.pushFriends(r.a === me ? r.b : r.a);
    return { user };
  }

  // Players whose username starts with `query` (as you type in "Add a friend"), with how each is
  // related to me: 'friend', 'requested' (I asked), 'incoming' (they asked), 'blocked' (I blocked
  // them) or null. Players who blocked me don't show up.
  async search(token, query) {
    const me = await this.auth(token);
    if (!me) return unauthorized();
    const q = String(query || '').trim().toLowerCase();
    if (!q) return { users: [] };
    if (!/^[a-z0-9_]{1,20}$/.test(q)) return { users: [] }; // can't match any username
    if (!this.burst(`search:${me}`, BURSTS.search)) return fail(429, 'Slow down a little');
    // Usernames are a-z, 0-9 and _ in lower case, all below '~' (0x7e): a range scan on the key.
    const rows = this.rows(`SELECT id FROM users WHERE id >= ? AND id < ? AND id != ?
      AND id NOT IN (SELECT blocker FROM blocks WHERE blocked = ?) ORDER BY id LIMIT ?`,
    q, `${q}~`, me, me, SEARCH_RESULTS);
    const users = rows.map(({ id }) => {
      let relation = null;
      if (this.row('SELECT 1 AS yes FROM blocks WHERE blocker = ? AND blocked = ?', me, id)) relation = 'blocked';
      else {
        const [a, b] = pair(me, id);
        const link = this.row('SELECT status, requester FROM friends WHERE a = ? AND b = ?', a, b);
        if (link) relation = link.status === 'accepted' ? 'friend' : link.requester === me ? 'requested' : 'incoming';
      }
      return { ...this.publicUser(id), relation };
    });
    return { users };
  }

  // ---------- finished games: ratings and history ----------

  // Before a game between two signed-in players starts: has either blocked the other, and how
  // many rated games have they played against each other in the last day?
  pairCheck(x, y) {
    const a = String(x).toLowerCase();
    const b = String(y).toLowerCase();
    const ratedToday = this.row(`SELECT COUNT(*) AS n FROM games WHERE rated = 1 AND ended > ?
      AND ((x_id = ? AND o_id = ?) OR (x_id = ? AND o_id = ?))`, Date.now() - DAY, a, b, b, a).n;
    return { blocked: this.blockedBetween(a, b), ratedToday, ratedLimit: RATED_PER_PAIR_PER_DAY, ratedCapped: ratedToday >= RATED_PER_PAIR_PER_DAY };
  }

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
    const reasons = ['win', 'draw', 'agreed', 'forfeit'];
    const moves = Array.isArray(game.moves) ? game.moves : [];
    this.sql.exec(`INSERT INTO games (code, x_id, o_id, x_name, o_name, winner, reason, rated,
        x_before, x_after, o_before, o_after, moves, started, ended)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    String(game.code), xu?.id ?? null, ou?.id ?? null, String(game.X.name || 'X').slice(0, 20), String(game.O.name || 'O').slice(0, 20),
    ['X', 'O', 'draw'].includes(game.winner) ? game.winner : 'draw', reasons.includes(game.reason) ? game.reason : 'win',
    ratingChange ? 1 : 0,
    ratingChange ? ratingChange.X.before : (xu ? xu.rating : null), ratingChange ? ratingChange.X.after : null,
    ratingChange ? ratingChange.O.before : (ou ? ou.rating : null), ratingChange ? ratingChange.O.after : null,
    JSON.stringify(moves.slice(0, 81).map((m) => [m.board | 0, m.cell | 0])),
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

  // ---------- friends and blocking ----------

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
    const blocked = this.rows('SELECT blocked FROM blocks WHERE blocker = ? ORDER BY at DESC', me)
      .map((r) => this.publicUser(r.blocked)).filter(Boolean);
    const byName = (p, q) => p.username.localeCompare(q.username, undefined, { sensitivity: 'base' });
    friends.sort((p, q) => (q.online - p.online) || (q.unread > 0) - (p.unread > 0) || byName(p, q));
    incoming.sort(byName);
    outgoing.sort(byName);
    return { friends, incoming, outgoing, blocked };
  }

  // Ask someone to be friends, or accept their request if they already asked.
  async addFriend(token, username) {
    const me = await this.auth(token);
    if (!me) return unauthorized();
    const other = String(username || '').trim().toLowerCase();
    if (!other) return fail(400, 'Enter a username');
    if (other === me) return fail(400, "That's you!");
    if (!this.publicUser(other)) return fail(404, 'No player with that username');
    if (this.row('SELECT 1 AS yes FROM blocks WHERE blocker = ? AND blocked = ?', me, other)) {
      return fail(409, 'You blocked this player. Unblock them first.');
    }
    // Their block isn't revealed: it looks the same as any request that can't be sent.
    if (this.row('SELECT 1 AS yes FROM blocks WHERE blocker = ? AND blocked = ?', other, me)) {
      return fail(403, "You can't add this player");
    }
    const [a, b] = pair(me, other);
    const existing = this.row('SELECT status, requester FROM friends WHERE a = ? AND b = ?', a, b);
    if (existing?.status === 'accepted') return fail(409, 'You are already friends');
    if (existing?.requester === me) return fail(409, 'You already asked. Waiting for them to accept.');
    if (existing) {
      this.sql.exec("UPDATE friends SET status = 'accepted', at = ? WHERE a = ? AND b = ?", Date.now(), a, b);
      this.friendEvent(other, 'accepted', me);
    } else {
      if (!this.allowed(`friendreq:${me}`, LIMITS.friendRequests)) return fail(429, "You've sent a lot of requests. Try again in a while.");
      if (this.row('SELECT COUNT(*) AS n FROM friends WHERE a = ? OR b = ?', me, me).n >= MAX_FRIENDS) {
        return fail(409, `You can have at most ${MAX_FRIENDS} friends and requests`);
      }
      this.sql.exec("INSERT INTO friends (a, b, status, requester, at) VALUES (?, ?, 'pending', ?, ?)", a, b, me, Date.now());
      this.count(`friendreq:${me}`);
      this.friendEvent(other, 'request', me);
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
    this.unlink(me, other);
    this.pushFriends(other);
    return this.friendList(me);
  }

  // Block a player: ends any friendship or request between you, deletes your messages, and from
  // then on they can't send you requests, find you in search, or join your games.
  async block(token, username) {
    const me = await this.auth(token);
    if (!me) return unauthorized();
    const other = String(username || '').trim().toLowerCase();
    if (other === me) return fail(400, "You can't block yourself");
    if (!this.publicUser(other)) return fail(404, 'No player with that username');
    if (this.row('SELECT COUNT(*) AS n FROM blocks WHERE blocker = ?', me).n >= MAX_BLOCKS) return fail(409, `You can block at most ${MAX_BLOCKS} players`);
    this.unlink(me, other);
    this.sql.exec('INSERT OR IGNORE INTO blocks (blocker, blocked, at) VALUES (?, ?, ?)', me, other, Date.now());
    this.pushFriends(other);
    return this.friendList(me);
  }

  async unblock(token, username) {
    const me = await this.auth(token);
    if (!me) return unauthorized();
    this.sql.exec('DELETE FROM blocks WHERE blocker = ? AND blocked = ?', me, String(username || '').trim().toLowerCase());
    return this.friendList(me);
  }

  unlink(me, other) {
    const [a, b] = pair(me, other);
    this.sql.exec('DELETE FROM friends WHERE a = ? AND b = ?', a, b);
    this.sql.exec('DELETE FROM messages WHERE (sender = ? AND recipient = ?) OR (sender = ? AND recipient = ?)', me, other, other, me);
  }

  blockedBetween(x, y) {
    return Boolean(this.row('SELECT 1 AS yes FROM blocks WHERE (blocker = ? AND blocked = ?) OR (blocker = ? AND blocked = ?)', x, y, y, x));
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
    const clean = cleanText(text);
    if (!clean) return fail(400, 'Type a message first');
    if (clean.length > MAX_MESSAGE) return fail(400, `Messages can be at most ${MAX_MESSAGE} characters`);
    return this.deliver(me, String(username || '').toLowerCase(), clean, null);
  }

  // From the Worker, after it made a game for `from` to play `to`.
  invite(from, to, code) {
    if (!/^\d{6}$/.test(String(code))) return fail(400, 'Bad game code');
    return this.deliver(String(from).toLowerCase(), String(to).toLowerCase(), 'Invited you to a game', String(code));
  }

  deliver(me, other, body, code) {
    if (!this.areFriends(me, other)) return fail(403, 'You can only message friends');
    if (!this.burst(`msg:${me}`, BURSTS.message)) return fail(429, 'Slow down a little');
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
    // Not in the app right now: a notification on their phone or computer, if they turned them on.
    if (!this.online(other)) {
      const from = message.from;
      this.ctx.waitUntil(this.notify(other, {
        title: from,
        body: code ? 'Invited you to a game' : body.length > 140 ? `${body.slice(0, 139)}…` : body,
        url: `./?dm=${encodeURIComponent(from)}`,
        tag: `dm-${from}`,
      }));
    }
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

  // ---------- notifications ----------

  // The public half of our push signing key, which pages need to subscribe.
  pushKey() {
    return { key: this.vapid.publicKey };
  }

  // This device wants notifications: remember its push address, tied to this sign-in.
  async subscribePush(token, subscription) {
    const me = await this.auth(token);
    if (!me) return unauthorized();
    const sub = cleanSubscription(subscription);
    if (!sub) return fail(400, "That browser's notification address isn't one we can use");
    const session = await sha256(token);
    this.sql.exec(`INSERT OR REPLACE INTO push_subs (endpoint, user, session, p256dh, auth, created) VALUES (?, ?, ?, ?, ?, ?)`,
      sub.endpoint, me, session, sub.p256dh, sub.auth, Date.now());
    this.sql.exec(`DELETE FROM push_subs WHERE user = ? AND endpoint NOT IN
      (SELECT endpoint FROM push_subs WHERE user = ? ORDER BY created DESC LIMIT ?)`, me, me, MAX_PUSH_DEVICES);
    return { ok: true };
  }

  async unsubscribePush(token, endpoint) {
    const me = await this.auth(token);
    if (!me) return unauthorized();
    this.sql.exec('DELETE FROM push_subs WHERE user = ? AND endpoint = ?', me, String(endpoint || ''));
    return { ok: true };
  }

  // A friend is waiting in the lobby for anyone to play (called by the game). Friends in the app get
  // a pop-up; the rest get a notification. At most once every 15 minutes per player, so starting
  // a few games in a row doesn't spam anyone.
  async friendWaiting(host, code) {
    const id = String(host).toLowerCase();
    const name = this.publicUser(id)?.username;
    if (!name || !/^\d{6}$/.test(String(code))) return;
    if (!this.allowed(`lobbynote:${id}`, [1, 15 * MINUTE])) return;
    this.count(`lobbynote:${id}`);
    const data = {
      title: `${name} wants to play`,
      body: "They're waiting in the lobby for an opponent. Tap to play them.",
      url: `./?play=${code}`,
      tag: `lobby-${id}`,
    };
    await Promise.all(this.friendIds(id).map((f) => {
      if (this.online(f)) { this.push(f, { type: 'friend-game', from: name, code: String(code) }); return null; }
      return this.notify(f, data);
    }));
  }

  // It's `user`'s turn in a game they've closed (called by the game after the opponent's move).
  async yourTurn(user, code, opponentName) {
    const id = String(user).toLowerCase();
    if (!this.publicUser(id)) return;
    const by = String(opponentName || 'Your opponent').slice(0, 20);
    await this.notify(id, {
      title: `${by} played`,
      body: "It's your turn. Tap to jump back into the game.",
      url: `./?game=${encodeURIComponent(code)}`,
      tag: `turn-${code}`,
    });
  }

  // Tell `to` about a friend request from `fromId` ('request') or that `fromId` accepted theirs
  // ('accepted'): a pop-up if they're in the app, otherwise a notification. Once an hour at most
  // for the same pair, so cancelling and asking again doesn't spam anyone.
  friendEvent(to, kind, fromId) {
    const from = this.publicUser(fromId)?.username;
    if (!from || !this.publicUser(to)) return;
    const key = `friendnote:${kind}:${fromId}:${to}`;
    if (!this.allowed(key, [1, HOUR])) return;
    this.count(key);
    if (this.online(to)) {
      this.push(to, { type: 'friend-event', kind, from });
      return;
    }
    this.ctx.waitUntil(this.notify(to, kind === 'request'
      ? { title: `${from} wants to be friends`, body: 'Tap to accept or decline.', url: './?friends=1', tag: `friend-${fromId}` }
      : { title: `${from} accepted your friend request`, body: 'You can message them and invite them to games now.', url: `./?dm=${encodeURIComponent(from)}`, tag: `friend-${fromId}` }));
  }

  // Send a notification to every device of `id` that asked for them and is still signed in.
  async notify(id, data) {
    const subs = this.rows(`SELECT p.endpoint, p.p256dh, p.auth FROM push_subs p
      JOIN sessions s ON s.hash = p.session WHERE p.user = ?`, id);
    await Promise.all(subs.map(async (sub) => {
      const result = await sendPush(sub, data, this.vapid, PUSH_SUBJECT).catch(() => 'failed');
      if (result === 'gone') this.sql.exec('DELETE FROM push_subs WHERE endpoint = ?', sub.endpoint);
    }));
  }

  // ---------- your data ----------

  // Everything stored about you, as one JSON file you can download. Never includes password
  // hashes or sign-in tokens.
  async exportData(token) {
    const me = await this.auth(token);
    if (!me) return unauthorized();
    if (!this.burst(`export:${me}`, BURSTS.export)) return fail(429, 'You just downloaded your data. Try again later.');
    const u = this.row('SELECT username, rating, games, wins, losses, draws, avatar, created FROM users WHERE id = ?', me);
    const name = (id) => this.row('SELECT username FROM users WHERE id = ?', id)?.username || '(deleted account)';
    const iso = (t) => new Date(t).toISOString();
    const friendRows = this.rows('SELECT a, b, status, requester, at FROM friends WHERE a = ? OR b = ?', me, me);
    const gameRows = this.rows('SELECT * FROM games WHERE x_id = ? OR o_id = ? ORDER BY id', me, me);
    return {
      export: {
        exportedAt: iso(Date.now()),
        account: { ...u, created: iso(u.created) },
        friends: friendRows.filter((r) => r.status === 'accepted').map((r) => ({ username: name(r.a === me ? r.b : r.a), since: iso(r.at) })),
        requestsSent: friendRows.filter((r) => r.status === 'pending' && r.requester === me).map((r) => ({ username: name(r.a === me ? r.b : r.a), at: iso(r.at) })),
        requestsReceived: friendRows.filter((r) => r.status === 'pending' && r.requester !== me).map((r) => ({ username: name(r.requester), at: iso(r.at) })),
        blocked: this.rows('SELECT blocked, at FROM blocks WHERE blocker = ?', me).map((r) => ({ username: name(r.blocked), at: iso(r.at) })),
        messages: this.rows('SELECT * FROM messages WHERE sender = ? OR recipient = ? ORDER BY id', me, me).map((m) => this.publicMessage(m)),
        games: gameRows.map((r) => this.publicGame(r, me, true)),
        signIns: this.rows('SELECT created, used FROM sessions WHERE user = ? ORDER BY used DESC', me)
          .map((s) => ({ started: iso(s.created), lastUsed: iso(s.used) })),
        notificationDevices: this.rows('SELECT created FROM push_subs WHERE user = ? ORDER BY created DESC', me)
          .map((p) => ({ turnedOn: iso(p.created) })),
      },
    };
  }

  // ---------- live connection ----------

  async fetch(request) {
    const [client, server] = Object.values(new WebSocketPair());
    const me = await this.auth(socketToken(request));
    if (!me) {
      server.accept();
      server.close(4401, 'Not signed in');
      return upgradeResponse(request, client);
    }
    const wasOnline = this.online(me);
    this.ctx.acceptWebSocket(server, [me]);
    server.serializeAttachment({ user: me });
    server.send(JSON.stringify({ type: 'me', user: this.publicUser(me) }));
    server.send(JSON.stringify({ type: 'friends', ...this.friendList(me) }));
    if (!wasOnline) for (const f of this.friendIds(me)) this.pushFriends(f);
    return upgradeResponse(request, client);
  }

  // The page sends one thing here: that I'm typing a message to a friend (or stopped). It's
  // passed on to that friend if they're in the app, and never stored.
  async webSocketMessage(ws, message) {
    if (typeof message !== 'string' || message.length > 200) return;
    let msg;
    try { msg = JSON.parse(message); } catch { return; }
    if (!msg || msg.type !== 'typing' || typeof msg.to !== 'string') return;
    const me = (ws.deserializeAttachment() || {}).user;
    const to = msg.to.toLowerCase();
    if (!me || to === me || !this.online(to) || !this.burst(`typing:${me}`, BURSTS.typing)) return;
    if (!this.areFriends(me, to) || this.blockedBetween(me, to)) return;
    const from = this.publicUser(me)?.username;
    if (from) this.push(to, { type: 'typing', from, typing: msg.typing !== false });
  }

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

  // Persistent rate limits (SQLite): may `key` happen again? count(key) records that it did.
  allowed(key, [max, windowMs]) {
    return this.row('SELECT COUNT(*) AS n FROM limits WHERE key = ? AND at > ?', key, Date.now() - windowMs).n < max;
  }

  count(key) {
    this.sql.exec('INSERT INTO limits (key, at) VALUES (?, ?)', key, Date.now());
  }

  // Short bursts, in memory: allowed and counted in one go.
  burst(key, [max, windowMs]) {
    const now = Date.now();
    const times = (this.bursts.get(key) || []).filter((t) => now - t < windowMs);
    if (times.length >= max) { this.bursts.set(key, times); return false; }
    times.push(now);
    this.bursts.set(key, times);
    if (this.bursts.size > 5000) for (const k of [...this.bursts.keys()].slice(0, 1000)) this.bursts.delete(k);
    return true;
  }

  // An IP address as a rate-limit key: a keyed hash, so the database never holds addresses. IPv6
  // addresses are cut to their /64 (one home or phone usually has a whole /64).
  async ipHash(ip) {
    return hmacHex(this.ipKey, ipBucket(ip));
  }
}

// ---------- module helpers ----------

const DUMMY_SALT = '00000000000000000000000000000000';
const pair = (x, y) => (x < y ? [x, y] : [y, x]);
const fail = (status, error) => ({ error, status });
const unauthorized = () => fail(401, 'Please log in again');

// Control characters and invisible direction / override marks (which can make text look like
// something else) are removed from messages.
const INVISIBLE = /[\u0000-\u0008\u000b-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g;

function cleanText(text) {
  return typeof text === 'string' ? text.replace(INVISIBLE, '').trim() : '';
}

// algo 1: PBKDF2-SHA256, 100,000 rounds. algo 2: six of those chained (600,000 rounds), each link
// using the previous link's output as its password and a per-link salt.
export async function hashPassword(password, saltHex, algo = CURRENT_ALGO) {
  const salt = hexToBytes(saltHex);
  let input = new TextEncoder().encode(password);
  const links = algo === 2 ? PBKDF2_CHAIN : 1;
  for (let i = 0; i < links; i++) {
    const key = await crypto.subtle.importKey('raw', input, 'PBKDF2', false, ['deriveBits']);
    const linkSalt = i === 0 ? salt : new Uint8Array([...salt, i]);
    input = new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: linkSalt, iterations: PBKDF2_ROUNDS }, key, 256));
  }
  return bytesToHex(input);
}

// The token a WebSocket was opened with: sent as a sub-protocol ("utt.token.<hex>") so it never
// appears in a URL or a log, or (pages from before this change) in ?token=.
export function socketToken(request) {
  const offered = (request.headers.get('Sec-WebSocket-Protocol') || '').split(',').map((s) => s.trim());
  const t = offered.find((p) => p.startsWith(TOKEN_PROTOCOL_PREFIX));
  if (t) return t.slice(TOKEN_PROTOCOL_PREFIX.length);
  return new URL(request.url).searchParams.get('token');
}

// The 101 response. A page that offered our sub-protocol must get it named back, or the browser
// refuses the connection.
export const SOCKET_PROTOCOL = 'utt.v1';
export const TOKEN_PROTOCOL_PREFIX = 'utt.token.';
export function upgradeResponse(request, client) {
  const offered = (request.headers.get('Sec-WebSocket-Protocol') || '').split(',').map((s) => s.trim());
  const headers = offered.includes(SOCKET_PROTOCOL) ? { 'Sec-WebSocket-Protocol': SOCKET_PROTOCOL } : {};
  return new Response(null, { status: 101, webSocket: client, headers });
}

export function ipBucket(ip) {
  const s = String(ip || 'unknown');
  if (!s.includes(':')) return s;
  return s.split(':').slice(0, 4).join(':') + '::/64';
}

export async function hmacHex(keyHex, text) {
  const key = await crypto.subtle.importKey('raw', hexToBytes(keyHex), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return bytesToHex(new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(text))));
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

export function randomHex(bytes) {
  return bytesToHex(crypto.getRandomValues(new Uint8Array(bytes)));
}

const bytesToHex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
const hexToBytes = (hex) => new Uint8Array(hex.match(/../g).map((h) => parseInt(h, 16)));
