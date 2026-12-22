// Accounts, ratings, friends, messages and game history: one Durable Object ("accounts") with its
// own private SQLite database on Cloudflare. Nothing here goes to GitHub.
//
// Tables
//   users     id (the username in lower case), username (as typed), password hash + salt + algo,
//             rating and record (games, wins, losses, draws), profile picture, recovery email (in
//             lower case; empty if the player didn't give one, which is allowed). Usernames
//             and emails are unique ignoring capitals: with a Mike, nobody else can be mike, and
//             one email belongs to one account at most. bio: a line about themselves (up to
//             MAX_BIO characters), shown on their profile
//   codes     6-digit codes emailed to prove an email is yours (creating an account, a forgotten
//             password, a new recovery email): only a keyed hash of each code, its expiry (15
//             minutes) and how many wrong tries it's had (5 and it's gone)
//   sessions  a SHA-256 hash of each sign-in token (the token itself is only ever on the device)
//   friends   one row per pair (a < b): 'pending' (requested by `requester`) or 'accepted'
//   blocks    who has blocked whom: blocked players can't send requests, find you, or join your games
//   messages  messages between friends: text, or an invitation to a game (code). reactions:
//             who reacted with what (JSON: account id -> one of REACTIONS in site/js/rules.js).
//             edits: what an edited message said before, oldest first (JSON). unsent: when its
//             sender took it back (its text, earlier versions and reactions are deleted).
//             delivered_at / read_at: when it first reached a device of theirs, and was read
//   games     every finished game with at least one signed-in player: who played, the result,
//             the rating changes and all the moves, for the game history and replays
//   push_subs devices that asked for notifications (a push-service address and that device's
//             public keys), each tied to the sign-in that asked: logging out stops them
//   push_gone hashes of notification addresses the push service said had stopped working, so a
//             device still holding one is told to make a new one (kept 60 days)
//   limits    rate-limit counters that survive restarts (keys use a keyed hash of an IP address,
//             never the address itself)
//   meta      this object's own secrets (the key for those IP hashes, the push signing key)
//   banned_names  usernames (in lower case) the site's creator removed as inappropriate: nobody
//             can sign up with one again, or play under it without an account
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
// Recovery emails (see mailer.js for the sending): optional when creating an account. If one is
// given, the account is only made once the code emailed to its address is typed in; with none,
// it's made straight away (one can be added later in Settings). One email belongs to one account at most (creating an account
// says when an email is already used, like a taken username, limited to 20 tries an hour).
// "Forgot your username or password?" emails a code plus the username, and always answers the
// same whether or not the account exists. Changing the email needs the password and a code sent
// to the new address, and the old address is told. Emails are never shown to other players.
//
// Live updates: a signed-in page keeps one WebSocket open to this object (/me/live). It gets
//   { type: 'me', user }                                       my rating / record / picture changed
//   { type: 'friends', friends, incoming, outgoing, blocked }  my friends list changed
//   { type: 'message', message }                               a new message to or from me
//   { type: 'message-update', message }                        a message changed (an invitation's state,
//                                                              reactions, edited or unsent)
//   { type: 'receipt', by, upTo, at, read }                    a friend got (or, read: true, has read) my
//                                                              messages up to the one with id upTo
//   { type: 'reaction', from, body }                           a friend reacted to a message of mine
//   { type: 'history' }                                        one of my games was saved
//   { type: 'typing', from, typing }                           a friend started or stopped typing to me
//   { type: 'games', codes }                                   the games I'm playing, on any device (so
//                                                              every device I'm logged in on has them)
//   { type: 'settings', theme }                                my appearance setting ('light' | 'dark' |
//                                                              'system', or null if none saved yet)
//   { type: 'email', email }                                   my recovery email changed
// and sends { type: 'typing', to, typing } while I type a message to a friend,
// { type: 'presence', visible } whenever the page is shown or hidden, and { type: 'delivered', id }
// when a friend's message arrives (id: that message).
//
// Notifications vs. pop-ups: decided per device (a device = a sign-in: its pages' live
// connections and its notification address carry the same sign-in). A device showing the app
// gets the live update, shown as an in-app notification; every other device that turned
// notifications on gets a notification. A page that's open but hidden (another tab, the app in
// the background, a locked phone) keeps its connection for a while, so "connected" isn't
// "showing the app": each connection remembers whether its page is visible, and one that has
// stopped pinging no longer counts (lookingAt).
// The same goes for "online" in friends lists: a friend is online while they're looking at the
// app on some device (presenceChanged), not just while a page of theirs is connected.
//
// Ratings are Elo (see rating.js): everyone starts at 1200, and an upset moves more points than an
// expected result.

import { DurableObject } from 'cloudflare:workers';
import { START_RATING, MIN_RATING, stakes as eloStakes, change as eloChange } from './rating.js';
import { DEFAULT_AVATAR, mayUseAvatar } from '../../site/js/avatars.js';
import { checkPassword, checkEmail, normalizeEmail, USERNAME_RE, isReservedUsername, MAX_PASSWORD, CREATOR, MAX_BIO, cleanBio } from './passwords.js';
import { cleanSubscription, makeVapidKeys, sendPush, pushService } from './webpush.js';
import { sendMail, emails } from './mailer.js';
import { isReaction, whyNoEdit, whyNoUnsend } from '../../site/js/rules.js';

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const HISTORY_PAGE = 20;
const SEARCH_RESULTS = 8;
// Search: players who haven't blocked me (?: me) and aren't my friends or in a request either way
// with me (?, ?, ?: me).
const NOT_LINKED = `AND id NOT IN (SELECT blocker FROM blocks WHERE blocked = ?)
      AND id NOT IN (SELECT CASE WHEN a = ? THEN b ELSE a END FROM friends WHERE a = ? OR b = ?)`;
const BROWSE_PAGE = 50;                  // players per page in the list shown before anything is typed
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
const PRESENCE_CHECK_MS = 60 * 1000;  // while anyone is online, how often it's checked again
const MAX_PUSH_DEVICES = 10;             // per player; the oldest are dropped
const PUSH_SUBJECT = 'https://ultimate-ttt.mkoinvent.com'; // who push services can contact about our pushes
const CODE_TTL_MS = 15 * MINUTE;         // an emailed code works this long...
const CODE_TRIES = 5;                    // ...and is gone after this many wrong tries
const TOO_MANY_EMAILS = "We've sent a lot of emails there already. Wait an hour and try again.";
const NAME_NOT_ALLOWED = "That username isn't allowed. Pick another one.";
const EMAIL_TAKEN = 'That email is already used by another account. Forgot your password? Use "Forgot your username or password?" on the login screen.';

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
  mailPerAddress: [5, HOUR],             // emails to one address
  mailPerAddressDay: [10, DAY],
  mailPerIp: [20, HOUR],                 // codes asked for, per network address
  mailPerUser: [5, HOUR],                // new recovery emails tried, per player
  mailAll: [300, HOUR],                  // emails in total
  codeGuesses: [30, 15 * MINUTE],        // wrong codes per network address
};
const BURSTS = {
  message: [8, 10 * 1000],               // messages per player
  search: [30, 10 * 1000],               // searches per player
  export: [5, HOUR],                     // data downloads per player
  typing: [30, 10 * 1000],               // "typing…" signals per player
  react: [20, 10 * 1000],                // reactions per player
  change: [10, 10 * 1000],               // messages edited or unsent per player
  pushTest: [3, MINUTE],                 // test notifications per player
  bio: [10, MINUTE],                     // bio changes per player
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
      CREATE TABLE IF NOT EXISTS push_gone (hash TEXT PRIMARY KEY, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS playing (user TEXT NOT NULL, code TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (user, code));
      CREATE INDEX IF NOT EXISTS playing_code ON playing (code);
      CREATE TABLE IF NOT EXISTS banned_names (id TEXT PRIMARY KEY, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS codes (
        purpose TEXT NOT NULL, key TEXT NOT NULL, hash TEXT NOT NULL, data TEXT,
        tries INTEGER NOT NULL DEFAULT 0, expires INTEGER NOT NULL, PRIMARY KEY (purpose, key)
      );
    `);
    // Columns added after the first version.
    const columns = this.rows('PRAGMA table_info(users)').map((c) => c.name);
    if (!columns.includes('avatar')) this.sql.exec(`ALTER TABLE users ADD COLUMN avatar TEXT NOT NULL DEFAULT '${DEFAULT_AVATAR}'`);
    if (!columns.includes('algo')) this.sql.exec('ALTER TABLE users ADD COLUMN algo INTEGER NOT NULL DEFAULT 1');
    if (!columns.includes('email')) this.sql.exec('ALTER TABLE users ADD COLUMN email TEXT');
    if (!columns.includes('bio')) this.sql.exec("ALTER TABLE users ADD COLUMN bio TEXT NOT NULL DEFAULT ''");
    if (!columns.includes('theme')) this.sql.exec('ALTER TABLE users ADD COLUMN theme TEXT'); // appearance, shared by my devices
    // Game invitations remember how they went (see inviteUpdate): invite is 'waiting', 'rejected',
    // 'playing', 'finished', 'cancelled' (closed before the friend joined) or 'unfinished' (deleted
    // mid-game without an end); invite_game is the finished game in the history, and invite_winner
    // the winner's account id or 'draw'. Invitations sent before this have no state ('waiting').
    const messageColumns = this.rows('PRAGMA table_info(messages)').map((c) => c.name);
    if (!messageColumns.includes('invite')) this.sql.exec('ALTER TABLE messages ADD COLUMN invite TEXT');
    if (!messageColumns.includes('invite_game')) this.sql.exec('ALTER TABLE messages ADD COLUMN invite_game INTEGER');
    if (!messageColumns.includes('invite_winner')) this.sql.exec('ALTER TABLE messages ADD COLUMN invite_winner TEXT');
    // invite_settings: how the game was set up (JSON: the invited friend's side, rated,
    // spectators), so they can see it before they accept. Older invitations have none.
    if (!messageColumns.includes('invite_settings')) this.sql.exec('ALTER TABLE messages ADD COLUMN invite_settings TEXT');
    // reactions: who reacted to the message with what (JSON: account id -> emoji), or none.
    if (!messageColumns.includes('reactions')) this.sql.exec('ALTER TABLE messages ADD COLUMN reactions TEXT');
    // edits: earlier versions of an edited message, oldest first (JSON: [{ text, at }], at: when
    // that version was written). unsent: when the message was taken back, or none.
    if (!messageColumns.includes('edits')) this.sql.exec('ALTER TABLE messages ADD COLUMN edits TEXT');
    // edited_at: when the version showing now was written.
    if (!messageColumns.includes('edited_at')) this.sql.exec('ALTER TABLE messages ADD COLUMN edited_at INTEGER');
    if (!messageColumns.includes('unsent')) this.sql.exec('ALTER TABLE messages ADD COLUMN unsent INTEGER');
    // Receipts: when the message first reached a device of the recipient's, and when they read it.
    // Messages read before this have no time (only read = 1).
    if (!messageColumns.includes('delivered_at')) this.sql.exec('ALTER TABLE messages ADD COLUMN delivered_at INTEGER');
    if (!messageColumns.includes('read_at')) this.sql.exec('ALTER TABLE messages ADD COLUMN read_at INTEGER');
    if (!this.row("SELECT value FROM meta WHERE key = 'inviteBackfill'")) this.backfillFinishedInvites();
    // No two accounts with the same email (older accounts with none don't count).
    this.sql.exec('CREATE UNIQUE INDEX IF NOT EXISTS users_email ON users (email) WHERE email IS NOT NULL');
    // A column briefly used to block look-alike names (m1ke when mike exists), which are allowed
    // after all: only exact copies are refused, and the id already does that.
    if (columns.includes('skeleton')) {
      try {
        this.sql.exec('DROP INDEX IF EXISTS users_skeleton');
        this.sql.exec('ALTER TABLE users DROP COLUMN skeleton');
      } catch (err) {
        console.error('dropping skeleton failed', err);
      }
    }
    // The owner's account gets the M logo as its picture, once (they can change it afterwards).
    if (!this.row("SELECT value FROM meta WHERE key = 'ownerLogo'") && this.row("SELECT id FROM users WHERE id = 'derdzakistan'")) {
      this.sql.exec("UPDATE users SET avatar = 'm-logo' WHERE id = 'derdzakistan'");
      this.sql.exec("INSERT INTO meta (key, value) VALUES ('ownerLogo', '1')");
    }
    // A secret key for hashing IP addresses in rate limits, made once.
    if (!this.row("SELECT value FROM meta WHERE key = 'ipKey'")) {
      this.sql.exec("INSERT INTO meta (key, value) VALUES ('ipKey', ?)", randomHex(32));
    }
    this.ipKey = this.row("SELECT value FROM meta WHERE key = 'ipKey'").value;
    this.bursts = new Map(); // short rate limits, in memory: key -> times
    this.shownOnline = new Map(); // id -> true: friends were last told they're online (presenceChanged)
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
    ctx.blockConcurrencyWhile(async () => {
      if (this.checkInvitesSoon) await ctx.storage.setAlarm(Date.now() + 1000);
      else if (!(await ctx.storage.getAlarm())) await ctx.storage.setAlarm(Date.now() + CLEANUP_EVERY_MS);
      // The key that signs our notifications, made once. Its private half never leaves here.
      if (!this.row("SELECT value FROM meta WHERE key = 'vapid'")) {
        this.sql.exec("INSERT INTO meta (key, value) VALUES ('vapid', ?)", JSON.stringify(await makeVapidKeys()));
      }
      this.vapid = JSON.parse(this.row("SELECT value FROM meta WHERE key = 'vapid'").value);
    });
  }

  // Housekeeping every few hours: forget expired sign-ins and old rate-limit counters.
  // The same alarm also checks who's online every minute while anyone is (checkPresence).
  async alarm() {
    const now = Date.now();
    let cleanupAt = Number(this.row("SELECT value FROM meta WHERE key = 'cleanupAt'")?.value) || 0;
    if (now >= cleanupAt) {
      this.sql.exec('DELETE FROM sessions WHERE used < ? OR created < ?', now - SESSION_IDLE_MS, now - SESSION_MAX_MS);
      this.sql.exec('DELETE FROM limits WHERE at < ?', now - DAY);
      this.sql.exec('DELETE FROM push_subs WHERE session NOT IN (SELECT hash FROM sessions)');
      this.sql.exec('DELETE FROM codes WHERE expires < ?', now);
      this.sql.exec('DELETE FROM push_gone WHERE at < ?', now - 60 * DAY);
      const more = await this.checkOldInvites();
      cleanupAt = more ? now + 1000 : now + CLEANUP_EVERY_MS;
      this.sql.exec("INSERT OR REPLACE INTO meta (key, value) VALUES ('cleanupAt', ?)", String(cleanupAt));
    }
    const anyoneOnline = this.checkPresence();
    await this.ctx.storage.setAlarm(anyoneOnline ? Math.min(cleanupAt, now + PRESENCE_CHECK_MS) : cleanupAt);
  }

  // ---------- signing up, in and out ----------

  // Creating an account with a recovery email takes two steps. First signupCode() checks
  // everything and emails a code to the recovery email; then register() is sent the same details
  // plus that code, and makes the account. Without an email, only register() is called. Nothing is stored between the two except the code (the password isn't).
  //
  // An email that already belongs to an account is refused straight away, like a taken
  // username. Each try counts towards the per-address limit on codes first, so nobody can use
  // this to check a long list of emails.
  async signupCode(username, password, email, ip) {
    const checked = await this.checkSignup(username, password, email, ip);
    if (checked.error) return checked;
    const { name, id, address, ipKey } = checked;
    if (!address) return fail(400, 'Enter a recovery email');
    if (!this.allowed(`mailip:${ipKey}`, LIMITS.mailPerIp)) return fail(429, TOO_MANY_EMAILS);
    this.count(`mailip:${ipKey}`);
    if (this.emailOwner(address)) return fail(409, EMAIL_TAKEN);
    if (!(await this.mayEmail(address))) return fail(429, TOO_MANY_EMAILS);
    const code = await this.newCode('signup', `${await this.emailKey(address)}:${id}`);
    this.mailLater(address, emails.signupCode(code, name));
    return { sent: true };
  }

  // avatar: the profile picture picked while signing up (optional, one of AVATAR_IDS).
  // The recovery email is optional: with none (left empty), there's no code step and the account
  // is made straight away. It can be added later in Settings.
  async register(username, password, ip, avatar, email, code) {
    const checked = await this.checkSignup(username, password, email, ip);
    if (checked.error) return checked;
    const { name, id, address, ipKey } = checked;
    const picture = mayUseAvatar(avatar, id) ? avatar : DEFAULT_AVATAR;
    if (address) {
      const used = await this.useCode('signup', `${await this.emailKey(address)}:${id}`, code, ipKey);
      if (used.error) return used;
    }
    // Checked again: someone may have taken the username or email since the code was sent.
    const taken = () => (this.row('SELECT id FROM users WHERE id = ?', id) ? fail(409, 'That username is taken')
      : this.isBanned(id) ? fail(400, NAME_NOT_ALLOWED)
      : address && this.emailOwner(address) ? fail(409, EMAIL_TAKEN) : null);
    if (taken()) return taken();
    const salt = randomHex(16);
    const pass = await hashPassword(password, salt, CURRENT_ALGO);
    // Checked again after the await: someone else may have taken it meanwhile.
    if (taken()) return taken();
    this.sql.exec('INSERT INTO users (id, username, pass, salt, algo, rating, created, avatar, email) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      id, name, pass, salt, CURRENT_ALGO, START_RATING, Date.now(), picture, address || null);
    this.count(`signup:${ipKey}`);
    this.count(`signupday:${ipKey}`);
    this.count('signup:all');
    return { token: await this.newSession(id), user: this.profileUser(id), email: address || null };
  }

  // The checks both sign-up steps make. -> { name, id, address, ipKey } or { error, status }.
  // address is '' when no recovery email was given (fine for register, not for signupCode).
  async checkSignup(username, password, email, ip) {
    const name = typeof username === 'string' ? username.trim() : '';
    if (!USERNAME_RE.test(name)) return fail(400, 'Usernames are 3 to 20 letters, numbers or _');
    if (isReservedUsername(name)) return fail(400, 'That username is reserved. Pick another one.');
    if (this.isBanned(name.toLowerCase())) return fail(400, NAME_NOT_ALLOWED);
    const noEmail = email === undefined || email === null || normalizeEmail(email) === '';
    const bad = checkPassword(password, name) || (noEmail ? null : checkEmail(email));
    if (bad) return bad;
    const ipKey = await this.ipHash(ip);
    if (!this.allowed(`signup:${ipKey}`, LIMITS.signupPerIp) || !this.allowed(`signupday:${ipKey}`, LIMITS.signupPerIpDay)
      || !this.allowed('signup:all', LIMITS.signupAll)) {
      return fail(429, 'Too many new accounts right now. Try again later.');
    }
    const id = name.toLowerCase();
    if (this.row('SELECT id FROM users WHERE id = ?', id)) return fail(409, 'That username is taken');
    return { name, id, address: normalizeEmail(email), ipKey };
  }

  // Was this username removed by the site's creator as inappropriate? (id: in lower case)
  isBanned(id) {
    return Boolean(this.row('SELECT 1 AS yes FROM banned_names WHERE id = ?', id));
  }

  // For players who aren't logged in: may they play under this name? (Not a removed username.)
  nameBanned(name) {
    return this.isBanned(String(name || '').trim().toLowerCase());
  }

  // The account whose username is exactly `name`, ignoring capitals (Mike and mike), or null.
  // Players who aren't logged in can't play under it.
  usernameOwner(name) {
    const id = String(name || '').trim().toLowerCase();
    if (!id) return null;
    return this.row('SELECT username FROM users WHERE id = ?', id)?.username || null;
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
    return { token: await this.newSession(id), user: this.profileUser(id), email: this.emailOf(id) };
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
    this.notice(this.emailOf(me), emails.passwordChanged(username, 'changed'));
    return { ok: true };
  }

  // ---------- recovery email ----------

  // "Forgot your username or password?", step 1: `login` is a username or an email. If it's an
  // account with an email, a code (and the username) is emailed to it. The answer is the same
  // either way.
  async resetCode(login, ip) {
    if (!String(login || '').trim()) return fail(400, 'Enter your username or email');
    const ipKey = await this.ipHash(ip);
    if (!this.allowed(`mailip:${ipKey}`, LIMITS.mailPerIp)) return fail(429, TOO_MANY_EMAILS);
    this.count(`mailip:${ipKey}`);
    const user = this.findLogin(login);
    if (user?.email && (await this.mayEmail(user.email))) {
      const code = await this.newCode('reset', user.id);
      this.mailLater(user.email, emails.resetCode(code, user.username));
    }
    return { sent: true };
  }

  // Step 2: the code and a new password. Logs out every device, and signs in here.
  async resetPassword(login, code, password, ip) {
    const ipKey = await this.ipHash(ip);
    const user = this.findLogin(login);
    const used = await this.useCode('reset', user ? user.id : '', code, ipKey, false);
    if (used.error) return used;
    const bad = checkPassword(password, user.username);
    if (bad) return bad; // the code still works: they can pick another password
    this.sql.exec("DELETE FROM codes WHERE purpose = 'reset' AND key = ?", user.id);
    const salt = randomHex(16);
    this.sql.exec('UPDATE users SET pass = ?, salt = ?, algo = ? WHERE id = ?', await hashPassword(password, salt, CURRENT_ALGO), salt, CURRENT_ALGO, user.id);
    this.sql.exec('DELETE FROM sessions WHERE user = ?', user.id);
    this.sql.exec('DELETE FROM push_subs WHERE user = ?', user.id);
    this.sql.exec('DELETE FROM limits WHERE key = ? OR key = ?', `login:${user.id}`, `pwcheck:${user.id}`);
    for (const ws of this.ctx.getWebSockets(user.id)) {
      try { ws.close(4401, 'Password reset'); } catch {}
    }
    this.notice(user.email, emails.passwordChanged(user.username, 'reset'));
    return { token: await this.newSession(user.id), user: this.profileUser(user.id), email: user.email };
  }

  // Adding or changing my recovery email, step 1: my password and the new email. A code is
  // emailed to the new address.
  async emailCode(token, password, email) {
    const me = await this.auth(token);
    if (!me) return unauthorized();
    const bad = checkEmail(email);
    if (bad) return bad;
    const address = normalizeEmail(email);
    if (!this.allowed(`pwcheck:${me}`, LIMITS.passwordChecks)) return fail(429, 'Too many wrong passwords. Wait 15 minutes and try again.');
    if (typeof password !== 'string' || !(await this.checkUserPassword(me, password))) {
      this.count(`pwcheck:${me}`);
      return fail(401, 'Your password is wrong');
    }
    const { username, email: current } = this.row('SELECT username, email FROM users WHERE id = ?', me);
    if (current === address) return fail(400, "That's already your recovery email");
    // Counted before saying whether the email is taken, so this can't be used to check many emails.
    if (!this.allowed(`mailuser:${me}`, LIMITS.mailPerUser)) return fail(429, 'You\'ve tried a lot of emails. Wait an hour and try again.');
    this.count(`mailuser:${me}`);
    if (this.emailOwner(address)) return fail(409, 'That email is already used by another account');
    if (!(await this.mayEmail(address))) return fail(429, TOO_MANY_EMAILS);
    const code = await this.newCode('email', me, { email: address });
    try {
      await sendMail(this.env, { to: address, ...emails.emailCode(code, username) });
    } catch (err) {
      console.error('email failed', err.message);
      this.sql.exec("DELETE FROM codes WHERE purpose = 'email' AND key = ?", me);
      return fail(502, "The email couldn't be sent. Check the address, or try again in a minute.");
    }
    return { sent: true };
  }

  // Step 2: the code from that email. The old address (if there was one) is told.
  async confirmEmail(token, code, ip) {
    const me = await this.auth(token);
    if (!me) return unauthorized();
    const used = await this.useCode('email', me, code, await this.ipHash(ip));
    if (used.error) return used;
    const address = used.data.email;
    const { username, email: old } = this.row('SELECT username, email FROM users WHERE id = ?', me);
    if (this.emailOwner(address)) return fail(409, 'That email is already used by another account');
    try {
      this.sql.exec('UPDATE users SET email = ? WHERE id = ?', address, me);
    } catch {
      return fail(409, 'That email is already used by another account'); // taken a moment ago
    }
    if (old && old !== address) this.notice(old, emails.emailChanged(username, address));
    this.push(me, { type: 'email', email: address }); // my other devices
    return { email: address };
  }

  emailOf(id) {
    return this.row('SELECT email FROM users WHERE id = ?', id)?.email || null;
  }

  emailOwner(address) {
    return this.row('SELECT id, username FROM users WHERE email = ?', address);
  }

  // A username or an email -> { id, username, email } or null.
  findLogin(login) {
    const s = String(login || '').trim().toLowerCase();
    if (!s || s.length > 254) return null;
    return this.row(`SELECT id, username, email FROM users WHERE ${s.includes('@') ? 'email' : 'id'} = ?`, s);
  }

  // A new 6-digit code for `purpose` + `key` (replacing any earlier one), stored only as a keyed hash.
  async newCode(purpose, key, data = null) {
    const code = String(100000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 900000));
    this.sql.exec('INSERT OR REPLACE INTO codes (purpose, key, hash, data, tries, expires) VALUES (?, ?, ?, ?, 0, ?)',
      purpose, key, await this.codeHash(purpose, key, code), data ? JSON.stringify(data) : null, Date.now() + CODE_TTL_MS);
    return code;
  }

  // Is `code` the right one? -> { data } (and the code is used up, if `consume`), or an error.
  // Wrong guesses are counted, per code and per network address.
  async useCode(purpose, key, code, ipKey, consume = true) {
    if (!this.allowed(`codeguess:${ipKey}`, LIMITS.codeGuesses)) return fail(429, 'Too many wrong codes. Wait 15 minutes and try again.');
    const typed = String(code ?? '').replace(/[\s-]/g, '').slice(0, 20);
    const hash = await this.codeHash(purpose, key, typed);
    const row = this.row('SELECT hash, data, tries, expires FROM codes WHERE purpose = ? AND key = ?', purpose, key);
    if (!row || row.expires < Date.now() || !/^\d{6}$/.test(typed) || !safeEqual(hash, row.hash)) {
      this.count(`codeguess:${ipKey}`);
      if (row && (row.tries + 1 >= CODE_TRIES || row.expires < Date.now())) this.sql.exec('DELETE FROM codes WHERE purpose = ? AND key = ?', purpose, key);
      else if (row) this.sql.exec('UPDATE codes SET tries = tries + 1 WHERE purpose = ? AND key = ?', purpose, key);
      return fail(400, 'That code is wrong or has expired. Check the newest email, or ask for a new code.');
    }
    if (consume) this.sql.exec('DELETE FROM codes WHERE purpose = ? AND key = ?', purpose, key);
    return { data: row.data ? JSON.parse(row.data) : null };
  }

  codeHash(purpose, key, code) {
    return hmacHex(this.ipKey, `code:${purpose}:${key}:${code}`);
  }

  // An email address as a key for codes and limits, so those never hold the address itself.
  emailKey(address) {
    return hmacHex(this.ipKey, `email:${address}`);
  }

  // May we email this address now? Counts it if so.
  async mayEmail(address) {
    const k = await this.emailKey(address);
    if (!this.allowed(`mailto:${k}`, LIMITS.mailPerAddress) || !this.allowed(`mailtoday:${k}`, LIMITS.mailPerAddressDay)
      || !this.allowed('mail:all', LIMITS.mailAll)) return false;
    this.count(`mailto:${k}`);
    this.count(`mailtoday:${k}`);
    this.count('mail:all');
    return true;
  }

  // Sends an email after answering (so how long the answer takes says nothing about whether an
  // account exists). If it fails, it's only logged.
  mailLater(to, mail) {
    this.ctx.waitUntil(sendMail(this.env, { to, ...mail }).catch((err) => console.error('email failed', err.message)));
  }

  // A short notice about the account (password or email changed), if it has an email.
  notice(to, mail) {
    if (!to || !this.allowed('mail:all', LIMITS.mailAll)) return;
    this.count('mail:all');
    this.mailLater(to, mail);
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
    this.removeUser(me);
    return { deleted: true };
  }

  // Admin: the site's creator (CREATOR) deletes another player's account, exactly as if that player
  // had deleted it themselves. Only the creator's own sign-in can do this, and it needs the
  // creator's password too (so a stolen sign-in alone can't wipe accounts). The creator's own
  // account can't be deleted this way.
  // reason 'username': the username is inappropriate. Then nobody can use that username again
  // (in any capitals, with or without an account), and the player is emailed why their account
  // was removed (if it has a recovery email).
  async adminDeleteAccount(token, password, username, reason) {
    const me = await this.auth(token);
    if (!me) return unauthorized();
    if (me !== CREATOR) return fail(403, 'Only the site creator can do that');
    if (!this.allowed(`pwcheck:${me}`, LIMITS.passwordChecks)) return fail(429, 'Too many wrong passwords. Wait 15 minutes and try again.');
    if (typeof password !== 'string' || !(await this.checkUserPassword(me, password))) {
      this.count(`pwcheck:${me}`);
      return fail(403, 'Wrong password');
    }
    const id = String(username || '').trim().toLowerCase();
    if (id === me) return fail(400, 'To delete your own account, use Settings → Delete account');
    const user = this.row('SELECT username, email FROM users WHERE id = ?', id);
    if (!user) return fail(404, 'No player with that username');
    const badName = reason === 'username';
    this.removeUser(id);
    if (badName) {
      this.sql.exec('INSERT OR IGNORE INTO banned_names (id, at) VALUES (?, ?)', id, Date.now());
      this.notice(user.email, emails.usernameRemoved(user.username));
    }
    console.log(badName ? 'admin removed account for its username' : 'admin deleted account', user.username);
    return { deleted: true, username: user.username, banned: badName };
  }

  // Deletes everything about one account and tells everyone it touched (its own pages are signed
  // out; friends, requests and blockers get their lists again).
  removeUser(me) {
    const friends = this.friendIds(me);
    const pending = this.rows("SELECT a, b FROM friends WHERE (a = ? OR b = ?) AND status = 'pending'", me, me).map((r) => (r.a === me ? r.b : r.a));
    const blockedMe = this.rows('SELECT blocker FROM blocks WHERE blocked = ?', me).map((r) => r.blocker);
    this.sql.exec('DELETE FROM users WHERE id = ?', me);
    this.sql.exec('DELETE FROM sessions WHERE user = ?', me);
    this.sql.exec('DELETE FROM push_subs WHERE user = ?', me);
    this.sql.exec('DELETE FROM playing WHERE user = ?', me);
    this.sql.exec('DELETE FROM friends WHERE a = ? OR b = ?', me, me);
    this.sql.exec('DELETE FROM blocks WHERE blocker = ? OR blocked = ?', me, me);
    this.sql.exec('DELETE FROM messages WHERE sender = ? OR recipient = ?', me, me);
    this.sql.exec('UPDATE games SET x_id = NULL WHERE x_id = ?', me);
    this.sql.exec('UPDATE games SET o_id = NULL WHERE o_id = ?', me);
    this.sql.exec('DELETE FROM games WHERE x_id IS NULL AND o_id IS NULL');
    this.sql.exec('DELETE FROM limits WHERE key = ? OR key = ? OR key = ? OR key = ?', `login:${me}`, `pwcheck:${me}`, `friendreq:${me}`, `mailuser:${me}`);
    this.sql.exec("DELETE FROM codes WHERE purpose IN ('reset', 'email') AND key = ?", me);
    for (const ws of this.ctx.getWebSockets(me)) {
      try { ws.close(4401, 'Account deleted'); } catch {}
    }
    for (const f of new Set([...friends, ...pending, ...blockedMe])) this.pushFriends(f);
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
    return { user: this.profileUser(id), email: this.emailOf(id) };
  }

  // A player's profile: picture, rating, record and bio. Anyone can see one, except a signed-in
  // player that player has blocked (for them it looks like there's no such player).
  async profile(username, token) {
    const id = String(username || '').trim().toLowerCase();
    const user = this.profileUser(id);
    const viewer = token ? await this.auth(token) : null;
    if (!user || (viewer && viewer !== id && this.row('SELECT 1 AS yes FROM blocks WHERE blocker = ? AND blocked = ?', id, viewer))) {
      return fail(404, 'No player with that username');
    }
    return { user };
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

  // publicUser plus the bio: for a profile, and a player's own account. (Lists of players, like
  // friends and search, leave the bio out to stay small.)
  profileUser(id) {
    const u = this.row('SELECT username, rating, games, wins, losses, draws, avatar, bio FROM users WHERE id = ?', id);
    return u || null;
  }

  // Set my bio ('' removes it).
  async setBio(token, bio) {
    const me = await this.auth(token);
    if (!me) return unauthorized();
    if (typeof bio !== 'string') return fail(400, 'Write a bio');
    const text = cleanBio(bio);
    if (text.length > MAX_BIO) return fail(400, `Bios are at most ${MAX_BIO} characters`);
    if (!this.burst(`bio:${me}`, BURSTS.bio)) return fail(429, 'Slow down a little');
    this.sql.exec('UPDATE users SET bio = ? WHERE id = ?', text, me);
    const user = this.profileUser(me);
    this.push(me, { type: 'me', user });
    return { user };
  }

  // Pick a profile picture (one of AVATAR_IDS that this account may use).
  async setAvatar(token, avatar) {
    const me = await this.auth(token);
    if (!me) return unauthorized();
    if (!mayUseAvatar(avatar, me)) return fail(400, 'Pick one of the pictures');
    this.sql.exec('UPDATE users SET avatar = ? WHERE id = ?', avatar, me);
    const user = this.profileUser(me);
    this.push(me, { type: 'me', user });
    for (const r of this.rows('SELECT a, b FROM friends WHERE a = ? OR b = ?', me, me)) this.pushFriends(r.a === me ? r.b : r.a);
    return { user };
  }

  // Players whose username starts with `query` (as you type in "Add a friend"), with how each is
  // related to me: 'blocked' (I blocked them) or null. It's a list of players to add, so my
  // friends, players I've asked and players who've asked me (they're in my requests) are left
  // out, and so are players who blocked me.
  //
  // With nothing typed, it's every such player, A to Z, BROWSE_PAGE at a time (the list that
  // opens when you tap the empty search box). after: the last username of the page before, for
  // the next page. -> { users, more } (more: there's another page).
  async search(token, query, after) {
    const me = await this.auth(token);
    if (!me) return unauthorized();
    const q = String(query || '').trim().toLowerCase();
    if (!q) return this.browse(me, after);
    if (!/^[a-z0-9_]{1,20}$/.test(q)) return { users: [] }; // can't match any username
    if (!this.burst(`search:${me}`, BURSTS.search)) return fail(429, 'Slow down a little');
    // Usernames are a-z, 0-9 and _ in lower case, all below '~' (0x7e): a range scan on the key.
    const rows = this.rows(`SELECT id FROM users WHERE id >= ? AND id < ? AND id != ? ${NOT_LINKED}
      ORDER BY id LIMIT ?`, q, `${q}~`, me, me, me, me, me, SEARCH_RESULTS);
    return { users: rows.map(({ id }) => this.searchResult(me, id)) };
  }

  browse(me, after) {
    if (!this.burst(`search:${me}`, BURSTS.search)) return fail(429, 'Slow down a little');
    const from = String(after || '').trim().toLowerCase().slice(0, 20);
    const rows = this.rows(`SELECT id FROM users WHERE id > ? AND id != ? ${NOT_LINKED}
      ORDER BY id LIMIT ?`, from, me, me, me, me, me, BROWSE_PAGE + 1);
    return { users: rows.slice(0, BROWSE_PAGE).map(({ id }) => this.searchResult(me, id)), more: rows.length > BROWSE_PAGE };
  }

  // A player in search results, with how they're related to me (see search).
  searchResult(me, id) {
    let relation = null;
    if (this.row('SELECT 1 AS yes FROM blocks WHERE blocker = ? AND blocked = ?', me, id)) relation = 'blocked';
    else {
      const [a, b] = pair(me, id);
      const link = this.row('SELECT status, requester FROM friends WHERE a = ? AND b = ?', a, b);
      if (link) relation = link.status === 'accepted' ? 'friend' : link.requester === me ? 'requested' : 'incoming';
    }
    return { ...this.publicUser(id), relation };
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
  //         reason: 'win' | 'draw' | 'agreed' | 'forfeit', rated, stakes, moves, startedAt,
  //         inviteId (the invitation message, for a game a friend was invited to) }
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
        this.push(id, { type: 'me', user: this.profileUser(id) });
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
    // A game from an invitation: the invitation now shows who won, and opens this game.
    if (game.inviteId) {
      const winner = game.winner === 'X' ? xu?.id : game.winner === 'O' ? ou?.id : 'draw';
      this.inviteUpdate(game.inviteId, { status: 'finished', gameId: id, winner: winner || null });
    }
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
      // The creator used to send every new account a request (many may still be waiting), so the
      // cap doesn't apply to them.
      if (me !== CREATOR && this.row('SELECT COUNT(*) AS n FROM friends WHERE a = ? OR b = ?', me, me).n >= MAX_FRIENDS) {
        return fail(409, `You can have at most ${MAX_FRIENDS} friends and requests`);
      }
      this.sql.exec("INSERT INTO friends (a, b, status, requester, at) VALUES (?, ?, 'pending', ?, ?)", a, b, me, Date.now());
      this.count(`friendreq:${me}`);
      this.friendEvent(other, 'request', me);
    }
    this.pushFriends(other);
    this.pushFriends(me); // my other devices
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
    this.pushFriends(me); // my other devices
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
    this.pushFriends(me); // my other devices
    return this.friendList(me);
  }

  async unblock(token, username) {
    const me = await this.auth(token);
    if (!me) return unauthorized();
    this.sql.exec('DELETE FROM blocks WHERE blocker = ? AND blocked = ?', me, String(username || '').trim().toLowerCase());
    this.pushFriends(me); // my other devices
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
    const rows = this.rows(`SELECT id, sender, recipient, body, code, at, read, invite, invite_game, invite_winner, invite_settings, reactions, edits, unsent, delivered_at, read_at FROM messages
      WHERE ((sender = ? AND recipient = ?) OR (sender = ? AND recipient = ?)) AND id < ?
      ORDER BY id DESC LIMIT ?`, me, other, other, me, beforeId, MESSAGE_PAGE + 1);
    const hasMore = rows.length > MESSAGE_PAGE;
    return { messages: rows.slice(0, MESSAGE_PAGE).reverse().map((m) => this.publicMessage(m)), hasMore, now: Date.now() };
  }

  async sendMessage(token, username, text) {
    const me = await this.auth(token);
    if (!me) return unauthorized();
    const clean = cleanText(text);
    if (!clean) return fail(400, 'Type a message first');
    if (clean.length > MAX_MESSAGE) return fail(400, `Messages can be at most ${MAX_MESSAGE} characters`);
    return this.deliver(me, String(username || '').toLowerCase(), clean, null);
  }

  // From the Worker, after it made a game for `from` to play `to`. settings: how the game is set
  // up, from the invited friend's side ({ side: 'X' | 'O' | 'random', rated, watchable }).
  invite(from, to, code, settings = null) {
    if (!/^\d{6}$/.test(String(code))) return fail(400, 'Bad game code');
    return this.deliver(String(from).toLowerCase(), String(to).toLowerCase(), 'Invited you to a game', String(code), cleanInviteSettings(settings));
  }

  async deliver(me, other, body, code, settings = null) {
    if (!this.areFriends(me, other)) return fail(403, 'You can only message friends');
    if (!this.burst(`msg:${me}`, BURSTS.message)) return fail(429, 'Slow down a little');
    const at = Date.now();
    const invite = code ? 'waiting' : null;
    const inviteSettings = code && settings ? JSON.stringify(settings) : null;
    this.sql.exec('INSERT INTO messages (sender, recipient, body, code, at, invite, invite_settings) VALUES (?, ?, ?, ?, ?, ?, ?)',
      me, other, body, code, at, invite, inviteSettings);
    const id = this.row('SELECT last_insert_rowid() AS id').id;
    // Keep each conversation to the latest MAX_MESSAGES_PER_PAIR.
    this.sql.exec(`DELETE FROM messages WHERE ((sender = ? AND recipient = ?) OR (sender = ? AND recipient = ?)) AND id <=
      (SELECT id FROM messages WHERE (sender = ? AND recipient = ?) OR (sender = ? AND recipient = ?) ORDER BY id DESC LIMIT 1 OFFSET ?)`,
    me, other, other, me, me, other, other, me, MAX_MESSAGES_PER_PAIR);
    const message = this.publicMessage({ id, sender: me, recipient: other, body, code, at, read: 0, invite, invite_settings: inviteSettings });
    this.push(me, { type: 'message', message });
    this.push(other, { type: 'message', message });
    this.pushFriends(other); // their unread count
    // A notification on each of their devices that isn't showing the app right now (if they
    // turned them on there).
    const from = message.from;
    const key = await this.deliveredKey(id);
    this.ctx.waitUntil(this.notify(other, {
      title: from,
      body: code ? inviteText(settings) : body.length > 140 ? `${body.slice(0, 139)}…` : body,
      url: `./?dm=${encodeURIComponent(from)}`,
      tag: `dm-${from}`,
      delivered: { id, key }, // the device sends this back when the notification arrives (pushDelivered)
    }));
    return { message };
  }

  // upTo: the newest message the page is showing (its id), so one that arrived since isn't
  // counted as read. Pages from before receipts don't send it: everything so far.
  async markRead(token, username, upTo) {
    const me = await this.auth(token);
    if (!me) return unauthorized();
    const other = String(username || '').toLowerCase();
    const max = Number.isInteger(upTo) && upTo > 0 ? upTo : Number.MAX_SAFE_INTEGER;
    const last = this.row('SELECT MAX(id) AS id FROM messages WHERE sender = ? AND recipient = ? AND read = 0 AND id <= ?', other, me, max).id;
    if (last) {
      const at = Date.now();
      this.sql.exec(`UPDATE messages SET read = 1, read_at = ?, delivered_at = COALESCE(delivered_at, ?)
        WHERE sender = ? AND recipient = ? AND read = 0 AND id <= ?`, at, at, other, me, last);
      this.pushReceipt(other, me, last, at, true);
    }
    this.pushFriends(me);
    return { ok: true };
  }

  // Friends' messages to `me` (up to id `upTo`) have reached one of my devices: note when, and
  // tell whoever sent them. sender: only theirs.
  markDelivered(me, upTo = Number.MAX_SAFE_INTEGER, sender = null) {
    const at = Date.now();
    const rows = this.rows(`SELECT sender, MAX(id) AS id FROM messages
      WHERE recipient = ? AND read = 0 AND delivered_at IS NULL AND id <= ? GROUP BY sender`, me, upTo);
    for (const r of rows) {
      if (sender && r.sender !== sender) continue;
      this.sql.exec(`UPDATE messages SET delivered_at = ?
        WHERE sender = ? AND recipient = ? AND read = 0 AND delivered_at IS NULL AND id <= ?`, at, r.sender, me, r.id);
      this.pushReceipt(r.sender, me, r.id, at, false);
    }
  }

  pushReceipt(to, by, upTo, at, read) {
    this.push(to, { type: 'receipt', by: this.publicUser(by)?.username || by, upTo, at: new Date(at).toISOString(), read });
  }

  // A notification about a message arrived on a device whose app may be closed: its service
  // worker (site/sw.js) says so. It has no sign-in, so it sends back the key that came inside the
  // (encrypted) notification, which only works for that one message.
  async pushDelivered(id, key) {
    if (!Number.isInteger(id) || typeof key !== 'string' || !safeEqual(key, await this.deliveredKey(id))) return fail(403, 'Not allowed');
    const m = this.row('SELECT sender, recipient FROM messages WHERE id = ?', id);
    if (m) this.markDelivered(m.recipient, id, m.sender);
    return { ok: true };
  }

  deliveredKey(id) {
    return hmacHex(this.ipKey, `delivered:${id}`);
  }

  publicMessage(m) {
    const name = (id) => this.row('SELECT username FROM users WHERE id = ?', id)?.username || id;
    const message = { id: m.id, from: name(m.sender), to: name(m.recipient), text: m.body, code: m.code || null, at: new Date(m.at).toISOString(), read: Boolean(m.read) };
    // A game invitation: where it stands (see the messages columns in the constructor). winner is
    // the winner's username, or 'draw'; gameId opens the finished game from either player's history.
    if (m.code) {
      message.invite = {
        status: m.invite || 'waiting',
        gameId: m.invite_game ?? null,
        winner: m.invite_winner ? (m.invite_winner === 'draw' ? 'draw' : name(m.invite_winner)) : null,
        settings: parseInviteSettings(m.invite_settings),
      };
    }
    // Reactions: [{ from: username, emoji }], in the order they were left.
    const reactions = parseReactions(m.reactions);
    message.reactions = Object.entries(reactions).map(([id, emoji]) => ({ from: name(id), emoji }));
    // Edited: what it said before, oldest first ([{ text, at }]). Unsent: only that it was sent.
    message.edits = parseEdits(m.edits).map((v) => ({ text: v.text, at: new Date(v.at).toISOString() }));
    message.unsent = Boolean(m.unsent);
    // Receipts: whether it reached a device of the recipient's, and when they read it (null: not
    // read, or read before the time was kept).
    message.delivered = Boolean(m.delivered_at || m.read);
    message.readAt = m.read_at ? new Date(m.read_at).toISOString() : null;
    return message;
  }

  // One of my own text messages to a friend, to edit or unsend. -> { me, other, m } or an error
  async myMessage(token, username, id) {
    const me = await this.auth(token);
    if (!me) return unauthorized();
    const other = String(username || '').toLowerCase();
    if (!this.areFriends(me, other)) return fail(403, 'You can only message friends');
    if (!this.burst(`change:${me}`, BURSTS.change)) return fail(429, 'Slow down a little');
    const m = this.row('SELECT * FROM messages WHERE id = ? AND sender = ? AND recipient = ?', Number(id) || 0, me, other);
    if (!m || m.unsent) return fail(404, 'That message is gone');
    if (m.code) return fail(400, "Game invitations can't be edited or unsent");
    return { me, other, m };
  }

  // Change what one of my messages says, within the limits in site/js/rules.js. The earlier
  // version is kept, and both players can see it. No new notification. -> { message }
  async editMessage(token, username, id, text) {
    const found = await this.myMessage(token, username, id);
    if (found.error) return found;
    const { m } = found;
    const clean = cleanText(text);
    if (!clean) return fail(400, 'Type a message first');
    if (clean.length > MAX_MESSAGE) return fail(400, `Messages can be at most ${MAX_MESSAGE} characters`);
    if (clean === m.body) return { message: this.publicMessage(m) };
    const edits = parseEdits(m.edits);
    const why = whyNoEdit(m.at, edits.length);
    if (why) return fail(409, why);
    edits.push({ text: m.body, at: m.edited_at || m.at });
    this.sql.exec('UPDATE messages SET body = ?, edits = ?, edited_at = ? WHERE id = ?', clean, JSON.stringify(edits), Date.now(), m.id);
    return { message: this.inviteChanged(m.id) };
  }

  // Take back one of my messages, within the limit in site/js/rules.js. Its text, earlier versions
  // and reactions are deleted for good; only "… unsent a message" stays in its place, and it
  // no longer counts as unread. -> { message }
  async unsendMessage(token, username, id) {
    const found = await this.myMessage(token, username, id);
    if (found.error) return found;
    const { other, m } = found;
    const why = whyNoUnsend(m.at);
    if (why) return fail(409, why);
    this.sql.exec("UPDATE messages SET body = '', edits = NULL, edited_at = NULL, reactions = NULL, read = 1, unsent = ? WHERE id = ?", Date.now(), m.id);
    if (!m.read) this.pushFriends(other); // their unread count
    return { message: this.inviteChanged(m.id) };
  }

  // React to a message in the conversation with a friend (theirs or mine), or take my reaction
  // off: emoji is one of REACTIONS, or '' to remove. One reaction per player per message: a new
  // one replaces the old. Both players' pages are told; the friend gets a notification when I
  // react to a message of theirs (unless they're looking at the app). -> { message }
  async react(token, username, id, emoji) {
    const me = await this.auth(token);
    if (!me) return unauthorized();
    const other = String(username || '').toLowerCase();
    if (!this.areFriends(me, other)) return fail(403, 'You can only message friends');
    const e = String(emoji ?? '');
    if (e && !isReaction(e)) return fail(400, 'Not a reaction');
    if (!this.burst(`react:${me}`, BURSTS.react)) return fail(429, 'Slow down a little');
    const m = this.row(`SELECT * FROM messages WHERE id = ? AND ((sender = ? AND recipient = ?) OR (sender = ? AND recipient = ?))`,
      Number(id) || 0, me, other, other, me);
    if (!m || m.unsent) return fail(404, 'That message is gone');
    const reactions = parseReactions(m.reactions);
    const before = reactions[me] || '';
    delete reactions[me]; // a changed reaction goes to the end
    if (e) reactions[me] = e;
    this.sql.exec('UPDATE messages SET reactions = ? WHERE id = ?', Object.keys(reactions).length ? JSON.stringify(reactions) : null, m.id);
    const message = this.inviteChanged(m.id);
    if (e && e !== before && m.sender === other) {
      const from = this.publicUser(me).username;
      const quoted = m.code ? 'your game invitation' : `“${m.body.length > 100 ? `${m.body.slice(0, 99)}…` : m.body}”`;
      const body = `Reacted ${e} to ${quoted}`;
      this.push(other, { type: 'reaction', from, body }); // the in-app notification, if they're elsewhere in the app
      this.ctx.waitUntil(this.notify(other, {
        title: from,
        body,
        url: `./?dm=${encodeURIComponent(from)}`,
        tag: `dm-${from}`,
      }));
    }
    return { message };
  }

  // ---------- game invitations ----------

  // The invited friend turns the invitation down. -> { message, code }; the Worker then closes
  // the game (the host's page says it was declined).
  async rejectInvite(token, username, id) {
    const me = await this.auth(token);
    if (!me) return unauthorized();
    const other = String(username || '').toLowerCase();
    const m = this.row('SELECT * FROM messages WHERE id = ? AND sender = ? AND recipient = ? AND code IS NOT NULL', Number(id) || 0, other, me);
    if (!m) return fail(404, 'No such invitation');
    if (m.invite && m.invite !== 'waiting') return fail(409, 'This invitation was already answered');
    this.sql.exec("UPDATE messages SET invite = 'rejected' WHERE id = ?", m.id);
    const by = this.publicUser(me).username;
    // The friend who sent it hears about it on each device that isn't showing the app (one that
    // is sees it on the game's screen or as an in-app notification).
    this.ctx.waitUntil(this.notify(m.sender, {
      title: `${by} declined your invitation`,
      body: 'Tap to message them.',
      url: `./?dm=${encodeURIComponent(by)}`,
      tag: `game-${m.code}`,
    }));
    return { message: this.inviteChanged(m.id), code: m.code, by };
  }

  // From a game made for an invitation (index.js), as it goes: { status: 'playing' } when the
  // friend joins, { status: 'cancelled' | 'unfinished' } when it's deleted without an end.
  // (A finished game is recorded by finishGame.) A status only moves forward: nothing replaces
  // 'rejected' or 'finished', and 'cancelled' only replaces 'waiting'.
  inviteUpdate(id, change) {
    const from = { playing: ['waiting'], cancelled: ['waiting'], unfinished: ['waiting', 'playing'], finished: ['waiting', 'playing'] }[change.status];
    if (!from) return { ok: false };
    const m = this.row('SELECT id, invite FROM messages WHERE id = ? AND code IS NOT NULL', Number(id) || 0);
    if (!m || !from.includes(m.invite || 'waiting')) return { ok: false };
    this.sql.exec('UPDATE messages SET invite = ?, invite_game = ?, invite_winner = ? WHERE id = ?',
      change.status, change.gameId ?? null, change.winner ?? null, m.id);
    this.inviteChanged(m.id);
    return { ok: true };
  }

  // Invitations sent before they kept a state (all 'waiting'), once: each whose game finished gets
  // its result. The game is the one in the history with the invitation's code and the same two
  // players, started within a minute before it was sent (the game is made just before).
  // checkOldInvites() then looks up the rest.
  backfillFinishedInvites() {
    const old = this.rows("SELECT id, sender, recipient, code, at FROM messages WHERE code IS NOT NULL AND invite IS NULL");
    for (const m of old) {
      const g = this.row(`SELECT id, x_id, o_id, winner FROM games WHERE code = ? AND started BETWEEN ? AND ?
        AND ((x_id = ? AND o_id = ?) OR (x_id = ? AND o_id = ?)) ORDER BY id LIMIT 1`,
      m.code, m.at - 60 * 1000, m.at + 1000, m.sender, m.recipient, m.recipient, m.sender);
      if (!g) continue;
      const winner = g.winner === 'X' ? g.x_id : g.winner === 'O' ? g.o_id : 'draw';
      this.sql.exec("UPDATE messages SET invite = 'finished', invite_game = ?, invite_winner = ? WHERE id = ?", g.id, winner, m.id);
    }
    this.sql.exec("INSERT OR REPLACE INTO meta (key, value) VALUES ('inviteBackfill', '1')");
    this.checkInvitesSoon = true; // the rest are checked against their games straight after (alarm)
  }

  // Older invitations with no finished game: if the game still exists it's linked to the
  // invitation (so it updates from now on, and says 'playing' if the friend joined); if it's gone,
  // it was closed or abandoned without an end: 'cancelled'.
  async checkOldInvites() {
    const old = this.rows('SELECT id, sender, recipient, code, at FROM messages WHERE code IS NOT NULL AND invite IS NULL LIMIT 50');
    for (const m of old) {
      let state = null;
      try { state = (await this.env.GAMES.get(this.env.GAMES.idFromName(m.code)).info()).state || null; } catch (err) { console.error('invitation check failed', err); continue; }
      const created = state ? Date.parse(state.createdAt) : NaN;
      const guest = state ? Object.values(state.players).find((p) => p.reservedFor) : null;
      const same = state && guest && guest.reservedFor.toLowerCase() === m.recipient && created > m.at - 60 * 1000 && created <= m.at + 1000;
      if (same && state.status === 'active') {
        this.sql.exec("UPDATE messages SET invite = 'waiting' WHERE id = ?", m.id);
        await this.env.GAMES.get(this.env.GAMES.idFromName(m.code)).linkInvite(m.id);
      } else if (!same || state.status !== 'active') {
        // Gone, or its code now belongs to another game. (A finished one still showing for a few
        // seconds is recorded by backfillFinishedInvites, but anything missed ends up here.)
        this.sql.exec("UPDATE messages SET invite = 'cancelled' WHERE id = ? AND invite IS NULL", m.id);
      }
      this.inviteChanged(m.id);
    }
    return old.length === 50; // more to do
  }

  // Tell both players' open pages how a message now stands (an invitation's state, reactions,
  // edited or unsent).
  inviteChanged(id) {
    const m = this.row('SELECT * FROM messages WHERE id = ?', id);
    const message = this.publicMessage(m);
    this.push(m.sender, { type: 'message-update', message });
    this.push(m.recipient, { type: 'message-update', message });
    return message;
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
    // An address the push service said had stopped working: the device should make a new one.
    if (this.row('SELECT 1 AS yes FROM push_gone WHERE hash = ?', await sha256(sub.endpoint))) return { ok: true, renew: true };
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
      if (this.connected(f)) this.push(f, { type: 'friend-game', from: name, code: String(code) });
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

  // Someone joined `user`'s game while they weren't looking at it (called by the game): the friend
  // they invited accepted (invite: true), or someone joined from the lobby or with the code.
  // yourTurn: it's the host's move first.
  async gameJoined(user, code, joinerName, { invite = false, yourTurn = false } = {}) {
    const id = String(user).toLowerCase();
    if (!this.publicUser(id)) return;
    const by = String(joinerName || 'Someone').slice(0, 20);
    await this.notify(id, {
      title: invite ? `${by} accepted your invitation` : `${by} joined your game`,
      body: yourTurn ? "It's your move. Tap to start the game." : 'Tap to go to the game.',
      url: `./?game=${encodeURIComponent(code)}`,
      tag: `game-${code}`,
    });
  }

  // A chat message in `user`'s game while they weren't looking at it (called by the game).
  async gameChat(user, code, fromName, text) {
    const id = String(user).toLowerCase();
    if (!this.publicUser(id)) return;
    const body = String(text || '');
    await this.notify(id, {
      title: String(fromName || 'Your opponent').slice(0, 20),
      body: body.length > 140 ? `${body.slice(0, 139)}…` : body,
      url: `./?game=${encodeURIComponent(code)}`,
      tag: `chat-${code}`,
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
    if (this.connected(to)) this.push(to, { type: 'friend-event', kind, from });
    this.ctx.waitUntil(this.notify(to, kind === 'request'
      ? { title: `${from} wants to be friends`, body: 'Tap to accept or decline.', url: './?friends=1', tag: `friend-${fromId}` }
      : { title: `${from} accepted your friend request`, body: 'You can message them and invite them to games now.', url: `./?dm=${encodeURIComponent(from)}`, tag: `friend-${fromId}` }));
  }

  // Send a notification to every device of `id` that asked for them and is still signed in,
  // except devices showing the app right now (they get the in-app notification instead). A device
  // is its sign-in: the page's live connection and its notification address share it. all: true
  // sends to every device anyway (the test in Settings). -> [{ service, result, status, reason }]
  async notify(id, data, { all = false } = {}) {
    const looking = new Set(all ? [] : this.ctx.getWebSockets(id)
      .filter((ws) => lookingAt(this.ctx, ws))
      .map((ws) => (ws.deserializeAttachment() || {}).session || 'unknown'));
    // A page from before pages said which sign-in they are: can't tell its device, so (as before)
    // it counts for all of them.
    if (looking.has('unknown')) return [];
    const subs = this.rows(`SELECT p.endpoint, p.p256dh, p.auth, p.session FROM push_subs p
      JOIN sessions s ON s.hash = p.session WHERE p.user = ?`, id).filter((sub) => !looking.has(sub.session));
    return Promise.all(subs.map(async (sub) => {
      const out = await sendPush(sub, data, this.vapid, PUSH_SUBJECT)
        .catch((err) => ({ result: 'failed', status: 0, reason: String(err?.message || err).slice(0, 200) }));
      const service = pushService(sub.endpoint);
      if (out.result === 'gone') {
        // The push service says this address has stopped working. Remember it (as a hash), so the
        // device is told to get a new one the next time it opens the app (subscribePush).
        this.sql.exec('DELETE FROM push_subs WHERE endpoint = ?', sub.endpoint);
        this.sql.exec('INSERT OR REPLACE INTO push_gone (hash, at) VALUES (?, ?)', await sha256(sub.endpoint), Date.now());
      }
      if (out.result !== 'sent') console.error('push not delivered', service, out.status, out.reason);
      return { service, ...out };
    }));
  }

  // Settings, "Send a test notification": one to each of my devices with notifications on, and
  // what each push service answered.
  async testPush(token) {
    const me = await this.auth(token);
    if (!me) return unauthorized();
    if (!this.burst(`pushtest:${me}`, BURSTS.pushTest)) return fail(429, 'You just sent a test. Wait a minute and try again.');
    const results = await this.notify(me, {
      title: 'Test notification',
      body: "Notifications work on this device. You'll get one like this for messages, friend requests, game chat and your turn.",
      url: './',
      tag: 'test',
    }, { all: true });
    return { results: results.map(({ service, result, status, reason }) => ({ service, result, status, reason })) };
  }

  // ---------- your data ----------

  // Everything stored about you, as one JSON file you can download. Never includes password
  // hashes or sign-in tokens.
  async exportData(token) {
    const me = await this.auth(token);
    if (!me) return unauthorized();
    if (!this.burst(`export:${me}`, BURSTS.export)) return fail(429, 'You just downloaded your data. Try again later.');
    const u = this.row('SELECT username, email AS recoveryEmail, bio, rating, games, wins, losses, draws, avatar, created FROM users WHERE id = ?', me);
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

  // ---------- keeping my devices in step ----------

  // The games each account is playing right now (set by index.js's Game as players join and games
  // end), so every device I'm logged in on can show and carry on all of them, wherever they were
  // started (index.js, Game.resume, gives each device its own key).
  nowPlaying(username, code) {
    const id = String(username || '').toLowerCase();
    if (!this.publicUser(id) || !/^\d{6}$/.test(String(code))) return { ok: false };
    if (!this.row('SELECT 1 AS yes FROM playing WHERE user = ? AND code = ?', id, String(code))) {
      this.sql.exec('INSERT INTO playing (user, code, at) VALUES (?, ?, ?)', id, String(code), Date.now());
      this.pushGames(id);
    }
    return { ok: true };
  }

  // A game ended or was deleted (or, with `username`, that player can no longer open it).
  stoppedPlaying(code, username = null) {
    const ids = this.rows('SELECT user FROM playing WHERE code = ?', String(code)).map((r) => r.user)
      .filter((id) => !username || id === String(username).toLowerCase());
    for (const id of ids) {
      this.sql.exec('DELETE FROM playing WHERE user = ? AND code = ?', id, String(code));
      this.pushGames(id);
    }
    return { ok: true };
  }

  gameCodes(id) {
    return this.rows('SELECT code FROM playing WHERE user = ? ORDER BY at', id).map((r) => r.code);
  }

  pushGames(id) {
    if (this.connected(id)) this.push(id, { type: 'games', codes: this.gameCodes(id) });
  }

  // Appearance (Light Mode, Dark Mode or System), the same on all my devices.
  async setTheme(token, theme) {
    const me = await this.auth(token);
    if (!me) return unauthorized();
    if (!['light', 'dark', 'system'].includes(theme)) return fail(400, 'Pick light, dark or system');
    this.sql.exec('UPDATE users SET theme = ? WHERE id = ?', theme, me);
    this.push(me, { type: 'settings', theme });
    return { theme };
  }

  // ---------- live connection ----------

  async fetch(request) {
    const [client, server] = Object.values(new WebSocketPair());
    const token = socketToken(request);
    const me = await this.auth(token);
    if (!me) {
      server.accept();
      server.close(4401, 'Not signed in');
      return upgradeResponse(request, client);
    }
    this.ctx.acceptWebSocket(server, [me]);
    // session: which sign-in (so which device) this page is, to match it to that device's
    // notifications (push_subs.session).
    server.serializeAttachment({ user: me, since: Date.now(), session: await sha256(token) });
    server.send(JSON.stringify({ type: 'me', user: this.profileUser(me) }));
    server.send(JSON.stringify({ type: 'friends', ...this.friendList(me) }));
    server.send(JSON.stringify({ type: 'games', codes: this.gameCodes(me) }));
    server.send(JSON.stringify({ type: 'settings', theme: this.row('SELECT theme FROM users WHERE id = ?', me)?.theme ?? null }));
    this.markDelivered(me); // whatever arrived while no page of theirs was open
    this.presenceChanged(me); // (the page says straight away if it's hidden, which is checked again)
    return upgradeResponse(request, client);
  }

  // What the page sends here: whether it's shown, that a friend's message arrived, and that I'm
  // typing a message to a friend (or stopped), which is passed on to that friend if they're in
  // the app, and never stored.
  async webSocketMessage(ws, message) {
    if (typeof message !== 'string' || message.length > 200) return;
    let msg;
    try { msg = JSON.parse(message); } catch { return; }
    if (msg && msg.type === 'presence') {
      const att = ws.deserializeAttachment() || {};
      ws.serializeAttachment({ ...att, visible: msg.visible !== false, since: Date.now() });
      if (att.user) this.presenceChanged(att.user);
      return;
    }
    if (msg && msg.type === 'delivered') {
      const user = (ws.deserializeAttachment() || {}).user;
      if (user && Number.isInteger(msg.id)) this.markDelivered(user, msg.id);
      return;
    }
    if (!msg || msg.type !== 'typing' || typeof msg.to !== 'string') return;
    const me = (ws.deserializeAttachment() || {}).user;
    const to = msg.to.toLowerCase();
    if (!me || to === me || !this.connected(to) || !this.burst(`typing:${me}`, BURSTS.typing)) return;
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
    if (me) this.presenceChanged(me, ws);
  }

  // Online, as friends see it: looking at the app right now on some device. A page that's open
  // but hidden (another tab, the app in the background, a locked phone) doesn't count, nor one
  // that has stopped pinging (a phone or computer that went to sleep): see lookingAt.
  online(id, leaving = null) {
    return this.ctx.getWebSockets(id).some((ws) => ws !== leaving && lookingAt(this.ctx, ws));
  }

  // Has any page open with a live connection (shown or not): it can be sent updates.
  connected(id, leaving = null) {
    return this.ctx.getWebSockets(id).some((ws) => ws !== leaving && ws.readyState === WebSocket.OPEN);
  }

  // Someone opened or closed the app, or it was shown or hidden: if that changed whether they're
  // online, their friends' lists are updated. (shownOnline: what friends were last told; it's
  // forgotten when this object sleeps, so the first check after that tells them again.)
  presenceChanged(id, leaving = null) {
    const on = this.online(id, leaving);
    if (this.shownOnline.get(id) === on) return;
    if (on) this.shownOnline.set(id, true);
    else this.shownOnline.delete(id);
    for (const f of this.friendIds(id)) this.pushFriends(f);
    if (on) this.ctx.waitUntil(this.checkPresenceSoon());
  }

  // A device that goes to sleep without a word stops pinging, and stops counting as online a
  // minute or so later, but nothing happens then to tell its friends. So while anyone is online,
  // their status is checked again every PRESENCE_CHECK_MS (the alarm).
  async checkPresenceSoon() {
    const due = Date.now() + PRESENCE_CHECK_MS;
    const set = await this.ctx.storage.getAlarm();
    if (!set || set > due) await this.ctx.storage.setAlarm(due);
  }

  checkPresence() {
    const ids = new Set(this.shownOnline.keys());
    for (const ws of this.ctx.getWebSockets()) {
      const id = (ws.deserializeAttachment() || {}).user;
      if (id) ids.add(id);
    }
    for (const id of ids) this.presenceChanged(id);
    return this.shownOnline.size > 0;
  }


  push(id, message) {
    const text = JSON.stringify(message);
    for (const ws of this.ctx.getWebSockets(id)) {
      try { ws.send(text); } catch {}
    }
  }

  pushFriends(id) {
    if (!this.connected(id) || !this.publicUser(id)) return;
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

// A message's reactions column -> { account id: emoji } (anything unexpected is dropped).
function parseReactions(json) {
  let r;
  try { r = JSON.parse(json || '{}'); } catch { return {}; }
  if (!r || typeof r !== 'object' || Array.isArray(r)) return {};
  return Object.fromEntries(Object.entries(r).filter(([, e]) => isReaction(e)));
}

// A message's edits column -> [{ text, at }], oldest first.
function parseEdits(json) {
  let list;
  try { list = JSON.parse(json || '[]'); } catch { return []; }
  return Array.isArray(list) ? list.filter((v) => v && typeof v.text === 'string' && Number.isFinite(v.at)) : [];
}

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

// Is someone looking at the page behind this connection? It must be open, its page must not have
// said it's hidden, and it must have been heard from in the last ALIVE_MS. Pages send "ping"
// every 25 seconds (answered without waking the object up, but the time is noted); a phone that
// froze or closed the app without a word stops pinging, so it stops counting within a minute or so.
const ALIVE_MS = 70 * 1000;
// A game invitation's settings, as stored and as sent to pages: the invited friend's side ('X'
// goes first, 'O' second, 'random' decided when they join), rated or not, and whether others
// can watch. Anything else is dropped.
function cleanInviteSettings(s) {
  if (!s || typeof s !== 'object') return null;
  return {
    side: ['X', 'O', 'random'].includes(s.side) ? s.side : 'random',
    rated: s.rated === true,
    watchable: s.watchable === true,
  };
}

function parseInviteSettings(text) {
  if (!text) return null;
  try { return cleanInviteSettings(JSON.parse(text)); } catch { return null; }
}

// The notification for an invitation: "Invited you to a rated game · you're X (first)".
function inviteText(settings) {
  if (!settings) return 'Invited you to a game';
  const side = settings.side === 'random' ? 'sides picked at random' : `you're ${settings.side} (${settings.side === 'X' ? 'first' : 'second'})`;
  return `Invited you to a${settings.rated ? ' rated' : 'n unrated'} game · ${side}`;
}

export function lookingAt(ctx, ws, now = Date.now()) {
  if (ws.readyState !== WebSocket.OPEN) return false;
  const att = ws.deserializeAttachment() || {};
  if (att.visible === false) return false;
  const pinged = ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() || 0;
  return Math.max(pinged, att.since || 0) > now - ALIVE_MS;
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
