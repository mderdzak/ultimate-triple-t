# Game server (Cloudflare) and the new site

This folder and `../site/` are the game, which keeps games and chats private on Cloudflare
instead of in this GitHub repo. (The original GitHub-based version was removed; a copy is on the
branch `backup/before-cloudflare`.)

- `server/` — the game server: a Cloudflare Worker with one Durable Object per game (board,
  chat, live connections), one for the lobby, one for accounts (`src/accounts.js`) and one for
  per-address rate limits (`src/guard.js`). See the top of `src/index.js`. Security notes:
  [`../SECURITY.md`](../SECURITY.md).
- `site/` — the website: the same game, talking to the server over live connections
  (WebSockets) instead of checking every 2 seconds.

## What's different for players

- Moves, chat, joins and the lobby update instantly.
- The chat is only sent to the two players (never spectators, never GitHub) and is deleted
  with the game.
- Games are deleted 30 s after they end, 30 min after an open game's host left without
  anyone joining, or after 24 h with nobody on the page and nothing happening.
- The "SHOW ME EVERYTHING" chat shortcut is gone: it opened the GitHub branch lists, which no
  longer hold anything.

## Setting it up in Cloudflare (one time)

1. **Server.** Workers & Pages → Create → Import a repository → this repo.
   Project name `ultimate-triple-t-server` (must match `name` in `wrangler.toml`), root
   directory `server`. It deploys to `https://ultimate-triple-t-server.<account>.workers.dev`,
   and redeploys whenever main changes. That URL goes in `site/js/config.js`.
2. **Site.** Workers & Pages → Create → Pages → Connect to Git → this repo.
   Project name `ultimate-triple-t`, no framework, no build command, build output directory
   `site`. It's served at `https://ultimate-triple-t.pages.dev` (add any other address it gets
   to `ALLOWED_ORIGINS` in `wrangler.toml`).
3. **Your subdomain** (the domain can stay at GoDaddy). In the Pages project → Custom
   domains → add `ultimate-ttt.mkoinvent.com` *first*, then add the CNAME record Cloudflare shows
   (name `ultimate-ttt`, value `ultimate-triple-t.pages.dev`) in GoDaddy's DNS. Add
   `https://ultimate-ttt.mkoinvent.com` to `ALLOWED_ORIGINS` (already done).
4. **The mailbox password** (for recovery emails). In the server Worker → Settings → Variables and
   Secrets → Add → type **Secret**, name `SMTP_PASSWORD`, value: the password of
   ultimate-ttt@mkoinvent.com at LuxSci → Deploy. (Or run `npx wrangler secret put SMTP_PASSWORD`
   in `server/`.) It's stored encrypted, and nobody can read it back, not even from the dashboard.
   Until it's set, nobody can create an account: the codes are only printed in the Worker's logs.
   The other mail settings (server, port, address, sender name) are in `wrangler.toml`.
   To check the mailbox settings by hand: `node scripts/send-test-email.mjs you@example.com`.

## Accounts

`src/accounts.js` is one more Durable Object (`Accounts`, added by the `v2` migration in
`wrangler.toml`) with its own SQLite database: users (username, password hash, recovery email, rating, record),
sign-in tokens (only their hashes), friends, messages between friends, and the history of
finished games (players, result, rating changes, moves). Rating maths is in `src/rating.js`. Pages that are logged in
keep one live connection to it (`/me/live`) for messages, friend requests, who's online and rating
changes. The routes are listed at the top of `src/index.js`. Nothing to set up: it deploys with the
rest of the server, and its database upgrades itself (new columns and tables are added on start).

## Running it locally

```
cd server && npm install && npm run dev      # server on http://localhost:8787
cd site && python3 -m http.server 8124       # site on http://127.0.0.1:8124
```

On localhost the site talks to the local server automatically. Without `SMTP_PASSWORD`, emails
aren't sent: each one (with its code) is printed in the server's terminal instead. To send real
emails locally, put `SMTP_PASSWORD=...` in `server/.dev.vars` (it's ignored by git).

## Cost

Cloudflare's free plan covers it: a live connection costs one request when it opens, each move
or chat message 1/20 of a request, and updates pushed out to players and spectators nothing. A
whole game is roughly 10 requests, against 100,000 a day. The free plan never bills; past the
daily limit it would stop working until the next day ($5/month removes that limit).
