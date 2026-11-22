# Ultimate Tic Tac Toe

Play Ultimate Tic Tac Toe with a friend in the browser. One player starts a game and gets a 6-digit code, and the other joins with it.

**Play:** https://ultimate-ttt.mkoinvent.com

## How it works

```
 browser ──(live WebSocket)──► game server (Cloudflare Worker + one Durable Object per game)
```

- `site/` is the website, on Cloudflare Pages (custom domain `ultimate-ttt.mkoinvent.com`, CNAME at GoDaddy).
- `server/` is the game server, a Cloudflare Worker. Each game is a Durable Object holding the board, the chat and the live connections; nothing is stored on GitHub. Moves, chat, joins and the lobby are pushed to pages instantly.
- The chat only goes to the two players (never to spectators) and is deleted with the game. Games are deleted 30 s after they end, 30 min after an open game's host left without anyone joining, or after 24 h abandoned.
- `site/js/game.js` is the rules engine, shared by the page and the server.

Setup, running locally and cost: see [`server/README.md`](server/README.md). Both deploy automatically from `main`.

## Game options

- **Start game:** the host chooses
  - **who to play:** *a friend* (the host types their name and sends them the code or link), or *anyone* (the game is listed in the lobby, and whoever joins types their own name);
  - **their side:** X, O or random. X always moves first;
  - **whether people can watch:** once both players are in, the game is listed in the lobby for anyone to spectate (board only, never the chat).
- **Join game:** enter the code, or open the host's **Copy link** link (`join.html?code=123456`), which messaging apps preview as "Join my game of Ultimate Tic Tac Toe".
- **Lobby:** open games waiting for anyone to join (while the host has the page open), and live games whose players allowed watching. Private games never appear.
- **Leaving:** a player who leaves a game in progress forfeits, and the other player is shown the win.

## The old version

Before November 2026 the site ran on GitHub Pages and a relay (`worker/`) stored each game and chat as branches in this repo. Those files (the top-level `index.html`, `join.html`, `css/`, `js/` and `worker/`) are no longer used. An exact copy of that version is on the branch `backup/before-cloudflare`.
