# Ultimate Tic Tac Toe

Play Ultimate Tic Tac Toe with a friend in the browser. One player starts a game and gets a 6-digit code, and the other joins with it.

**Play:** https://mderdzak.github.io/ultimate-triple-t/

## How it works

```
 browser ──► relay worker (Cloudflare, holds the GitHub token) ──► this repo, two short-lived branches per game
```

- **Start game:** creates two branches for the game: `game-<code>` (file `state.json`: the board, every move and the player names) and `chat-<code>` (file `chat.json`: the chat). The host chooses:
  - **who to play:** *a friend* (the host types their name and sends them the code or link), or *anyone* (the game is listed in the lobby, and whoever joins types their own name);
  - **their side:** X, O or random. X always moves first;
  - **whether people can watch:** once both players are in, the game is listed in the lobby for anyone to spectate.
- **Join game:** the second player enters the code and plays O. The host can also press **Copy link** and send that instead. The link goes to `join.html?code=123456`, which messaging apps preview as "Join my game of Ultimate Tic Tac Toe". Opening it shows "Play against <host>" with the code already filled in, so the friend just taps **Join**.
- **Lobby:** lists open games waiting for anyone to join, and live games whose players allowed watching. Private games never appear. Spectators see the board update live but never the chat; the worker doesn't even read the chat for them. An open game drops out of the lobby if its host's page hasn't checked in for about 2½ minutes (they closed the tab), and is deleted after 30 minutes if nobody joined.
- **Spectator count:** players and spectators of a game people can watch see "Number of Spectators" (under the chat, or beside the board for spectators). It isn't stored on GitHub: the worker keeps it in memory in a Cloudflare Durable Object, one per game, and a spectator who stops checking in drops off within 30 seconds.
- **Submit move:** the worker checks the move against the rules in `js/game.js` and commits the new board.
- **Waiting:** the waiting player's page checks for the opponent's move every couple of seconds.
- **Leaving:** a player who leaves a game in progress forfeits, and the other player is shown the win.
- **Nothing is kept:** when a game ends, by a final move or by a player leaving, both branches are deleted 10 seconds later (or sooner, as soon as the other player's page has shown them the result, unless people can watch the game: then it stays the full 10 seconds so spectators see how it ended). A cleanup that runs every minute catches finished games nobody deleted, and abandoned games are removed after 7 days.

Each game gets its own branches, with no shared history, because deleting a branch is what makes deletion stick. Deleting a *file* from a shared branch would leave it readable in the commit history.

**To look at a game's data** while it's in progress (the code is on the page's footer, "Game 123456"):
- board and moves: `https://github.com/<you>/ultimate-triple-t/blob/game-123456/state.json`
- chat: `https://github.com/<you>/ultimate-triple-t/blob/chat-123456/chat.json`
- everything live right now: `https://github.com/<you>/ultimate-triple-t/branches/all?query=game-` (and `chat-`)

Once a game is over those pages return 404. GitHub may keep a deleted branch's commits retrievable by their exact commit hash for a while; that is only a concern if the repo is public.

The site can't hold a GitHub token itself, because anyone could read it from the page. That's why a small worker sits in the middle.

## One-time setup

1. **Create a GitHub token** at https://github.com/settings/personal-access-tokens/new:
   - Repository access: *Only select repositories* → `ultimate-triple-t`
   - Permissions: *Contents* → **Read and write**
2. **Deploy the worker:**
   ```bash
   cd worker
   npm install
   npx wrangler login              # opens Cloudflare in your browser (free account)
   npx wrangler secret put GITHUB_TOKEN   # paste the token from step 1
   npx wrangler deploy             # prints https://ultimate-triple-t.<you>.workers.dev
   ```
3. **Point the site at the worker:** put the printed URL in `DEPLOYED_RELAY_URL` in `js/config.js`, then commit and push.

## Run locally

```bash
echo "GITHUB_TOKEN=<token from step 1>" > worker/.dev.vars   # gitignored
cd worker && npm run dev          # relay on http://localhost:8787
python3 -m http.server 8000       # in the repo root, then open http://localhost:8000
```

To try both players on one computer, open one tab at `http://localhost:8000` and the other at `http://127.0.0.1:8000`. Each address keeps its own saved game.

## Files

| Path | What it is |
| --- | --- |
| `index.html`, `css/style.css` | The page |
| `join.html` | Where join links point: gives the link preview its invite text, then opens the join screen |
| `js/app.js` | Screens, board UI, submit, polling |
| `js/game.js` | Rules engine, shared by the page and the worker |
| `js/api.js`, `js/config.js` | Calls to the worker, plus the worker URL |
| `worker/` | Cloudflare Worker that reads and writes game files on GitHub |

## Limits

GitHub allows 5,000 API calls an hour per token. A waiting player uses about 720 an hour, so roughly 6 games can run at the same time. The lobby is rebuilt at most every 8 seconds however many people have it open (about 450 calls an hour while anyone is looking, plus a read for each game that changed), and the host of an open game checks in once a minute. The spectator count doesn't use GitHub calls; each page asks for it every 10 seconds, which costs one Durable Object request (the free plan allows 100,000 a day).
