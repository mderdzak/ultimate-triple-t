// Guard: per-address rate limits for requests that don't go through the accounts object, so one
// address can't flood the server or try game codes until it finds someone's private game.
//
//   game-lookup   looking up or joining a game by its code
//   game-create   starting games
//   socket        opening live connections (lobby, games, your account)
//   public        public reads (profiles, the ratings list)
//
// Counters live in SQLite, so they survive restarts and deploys, and are keyed by a keyed hash of
// the address (IPv6 cut to its /64): the database never holds an IP address. Old counters are
// deleted every hour.

import { DurableObject } from 'cloudflare:workers';
import { hmacHex, ipBucket, randomHex } from './accounts.js';

const MINUTE = 60 * 1000;
export const GUARD_LIMITS = {
  'game-lookup': [40, 10 * MINUTE],
  'game-create': [30, 60 * MINUTE],
  socket: [150, 10 * MINUTE],
  public: [300, 10 * MINUTE],
};

export class Guard extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS hits (key TEXT NOT NULL, at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS hits_key ON hits (key, at);
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `);
    if (!this.sql.exec("SELECT value FROM meta WHERE key = 'ipKey'").toArray().length) {
      this.sql.exec("INSERT INTO meta (key, value) VALUES ('ipKey', ?)", randomHex(32));
    }
    this.ipKey = this.sql.exec("SELECT value FROM meta WHERE key = 'ipKey'").one().value;
    ctx.blockConcurrencyWhile(async () => {
      if (!(await ctx.storage.getAlarm())) await ctx.storage.setAlarm(Date.now() + 60 * MINUTE);
    });
  }

  // One request of `kind` from `ip`: true if it's allowed (and counted), false if over the limit.
  async hit(kind, ip) {
    const limit = GUARD_LIMITS[kind];
    if (!limit) return true;
    const [max, windowMs] = limit;
    const key = `${kind}:${await hmacHex(this.ipKey, ipBucket(ip))}`;
    const now = Date.now();
    const n = this.sql.exec('SELECT COUNT(*) AS n FROM hits WHERE key = ? AND at > ?', key, now - windowMs).one().n;
    if (n >= max) return false;
    this.sql.exec('INSERT INTO hits (key, at) VALUES (?, ?)', key, now);
    return true;
  }

  async alarm() {
    const longest = Math.max(...Object.values(GUARD_LIMITS).map(([, w]) => w));
    this.sql.exec('DELETE FROM hits WHERE at < ?', Date.now() - longest);
    await this.ctx.storage.setAlarm(Date.now() + 60 * MINUTE);
  }
}
