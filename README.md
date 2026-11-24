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
- `server/src/accounts.js` holds accounts, ratings, friends, messages and game history in a private SQLite database on Cloudflare (a Durable Object). `server/src/guard.js` rate-limits requests per address. Nothing goes to GitHub.

## Updates

After each update, a **What's new** pop-up lists what it added (once per device; not on a first visit). The footer shows which update you're on ("Updated 22 Nov 2026"); tap it to see the list again. The notes live in `site/js/whatsnew.js`, and every update adds an entry there (see `CLAUDE.md`).

## Security and privacy

The site only runs its own code plus Google Analytics (strict Content-Security-Policy with Trusted Types; no other third-party scripts, and self-hosted fonts), passwords are hashed with 600,000-round PBKDF2, sign-ins and game codes are rate-limited, and players can block others, download all their data, log out everywhere and delete their account. Details: [`SECURITY.md`](SECURITY.md) (including a checklist of dashboard settings only the owner can change) and, for players, the site's [privacy page](site/privacy.html).

Setup, running locally and cost: see [`server/README.md`](server/README.md). Both deploy automatically from `main`.

## Install it as an app

On iPhone or iPad, open the site in Safari, tap **Share** and **Add to Home Screen**. On a Mac, use Safari's **File → Add to Dock**. On Android or Chrome, use **Install app**. You get its own icon and a full-screen window with no browser bars, kept clear of the notch, rounded corners and home bar. Since iOS 26, iPhone and iPad blur the top of a Home Screen app under the clock and battery; the app pins a solid strip in the page's colour to the top (so iOS shows a solid bar there instead of the blur) and starts the page a little lower, so the top buttons stay sharp. Held sideways on a phone, a game puts the whole board on the left at the height of the screen, with everything else (names, buttons, chat, How to play) down the right; the home screen goes side by side too. It opens fast, always shows the latest version (if a window kept from before an update comes back, it reloads itself), shows a proper screen with no connection (and comes back by itself), and can notify you when a friend messages you or invites you to a game, even when it's closed. Turn notifications on in **Settings**; on iPhone that works once it's on the Home Screen (iOS 16.4 or later). The pieces are `site/manifest.webmanifest`, `site/icons/`, `site/sw.js`, `site/js/pwa.js`, `site/js/update-check.js`, `site/js/push.js` and `server/src/webpush.js`.

## Accounts (optional)

Anyone can still play by typing a name. Logging in adds:

- **Log in / create account** with a username, password and recovery email. Usernames are 3 to 20 letters, numbers or `_`, and no two can be the same, whatever the capitals (with a `Mike`, nobody else can be `mike`, though `M1ke` is fine). Players who aren't logged in can't play under a username either: the start and join forms refuse it, and an invited player who isn't logged in shows as "(guest)". Passwords need 10+ characters and can't be a common one; they're hashed (PBKDF2-SHA256, 600,000 rounds, a salt each).
- **Recovery email:** creating an account asks for one, and the account is only made once the 6-digit code emailed to it is typed in. Each email can belong to only one account. **Forgot your username or password?** on the login screen emails your username and a code to choose a new password (which logs you out everywhere else). Change the email in **Settings**, under Change password: it needs your password and a code sent to the new address, and the old address is told. Players who signed up before emails were asked for get a pop-up reminder to add one each time they open the app. Emails come from *Ultimate Tic Tac Toe* `<ultimate-ttt@mkoinvent.com>` through LuxSci, and are never shown to other players.
- **Rating:** Elo, everyone starts at 1200. Games are friendly (unrated) unless the host ticks **Rated game** when starting it. Only players who are logged in can join a rated game (the join screen and the lobby say so); leaving a game in progress counts as a loss. To keep ratings fair, games left or drawn by agreement before move 4 aren't rated, and two players get at most 5 rated games against each other a day. Your rating and record are on your account page, and the top 25 players are under **Top players** in the lobby.
- **How ratings move (Elo):** your expected score comes from the rating gap, and an upset moves more points than an expected result. If 1400 loses to 1200, 1400 drops 24 and 1200 gains 24; if 1200 loses to 1400, only 8 change hands. During a rated game a box above the board shows exactly what a win, draw or loss does to your rating (fixed when both players join, and applied exactly).
- **Draws:** either player can offer a draw (once per position). The other accepts, declines, or declines by just making a move.
- **Game history:** every game you finish while logged in is saved to your account page (result, opponent, rating change). Open one to replay it: ← and → step through the moves, Home and End jump to the start and end.
- **Friends:** search for players in the Friends screen: matching usernames show under the box as you type (type `j` and see john and josh, `joh` and only john), with whether you're already friends. Before you type anything, the same list shows every player but you, A to Z (50 at a time, more as you scroll). Pick one (click, or ↑/↓ and Enter) to send a request; they accept or decline. You see who's online. Every new account gets a friend request from `derdzakistan`, the site's creator (accept or decline it like any other); that account is quietly labelled "site creator" in friends, search, messages, games, replays and Top players (`CREATOR` in `site/js/rules.js`).
- **Profile pictures:** no uploads. When you create an account (and any time later on your account page), pick one of the pictures drawn in the site's style (X, O, a little board, crown, star, lightning, heart, moon, trophy, flame, leaf, sun, diamond, rocket, music note, cat) or your first letter in the site's serif on gold, red, blue or ink (the default is your letter on gold). It shows in the top bar, friends, search, messages, games and Top players.
- **Messages:** message friends any time, not just during a game. While a friend is typing to you, "… is typing" shows under the conversation and "typing…" beside them in your friends list (the game chat shows it too). Nothing about typing is stored. New messages show up live, with a notification and an unread count. **Invite to a game** (or **Play** in the friends list) makes a private game only that friend can join, and sends them the invitation in your messages. Removing a friend deletes your messages with them.
- **Blocking:** block a player from your conversation with them. They can't send you requests, message you, find you in search or join your games. Unblock them from the Friends screen.
- **Your account** (your name in the top bar) shows your picture, rating and record, and game history. Tap **Add a bio** under your name to write a line about yourself (up to 100 characters; line breaks become spaces).
- **Profiles:** tap a player in Friends (requests, friends, blocked), the search list, Top players or the top of a conversation to see their profile: picture, bio, rating and record, with Add friend / Accept / Message / Play as fits. Back returns to where you were; your own name opens Your account. If a player has blocked you, their profile says "This player isn't available".
- **Settings** (the gear in the top bar, or **Settings** on your account page): Appearance (light, dark or system), Notifications, Change password, Recovery email, Your data and devices (**download your data**, **log out everywhere**), Delete account (rating, friends and messages go with it), and Log out.
- Tapping the top-bar button for the screen you're already on (Friends, your name or the gear) takes you back to the home screen.
- **In-app notifications** (`site/js/banner.js`): while you're using the app or the website (any device, any browser), what would have been a notification drops in from the top of the screen instead, with the same words: a friend's message or game invitation, a friend request or a request accepted, a friend waiting in the lobby, and moves, joins, draw offers, chat and results in your other games. Tap one to go there (or use its button: Join, View, Play, Go to game), swipe it up or tap × to close it. Up to three stack; a newer one from the same friend or game replaces the older. Anything that arrives while the page is hidden waits until you come back, unless notifications are on for that device.
- **When notifications are sent:** to each device with notifications on that isn't showing the app right now (a device that is gets the in-app notification instead). Every open page tells the server when it's shown or hidden, and a page that stops pinging stops counting within about a minute, so a hidden tab, the app in the background or a locked phone gets the notification at once. "Your turn" is the exception: none while you're looking at that game on any device. Once turned on, a device's notifications stay on until its owner turns them off in Settings: logging out or switching accounts doesn't touch them (whoever logs in next there gets their own), and if the browser replaces or loses its notification address, or the push service says it stopped working, the app quietly sets up a new one the next time it opens (permission is already granted, so nothing is asked). **Settings → Notifications → Send a test notification** sends one to each of your devices and shows what Apple's or Google's push server answered.

## Game options

- **Start game:** the host chooses
  - **who to play:** *a friend* (the host gets a code or link to send; logged in, they can instead pick one of their friends to invite, and then only that friend can join), or *anyone* (the game is listed in the lobby). The host never names the opponent: until someone joins, the seat says "Friend" (or the invited friend's username) or "Open seat", and whoever joins plays under their username if they're logged in, or types their own name if not;
  - **their side:** X, O or random. X always moves first;
  - **whether people can watch:** once both players are in, the game is listed in the lobby for anyone to spectate (board only, never the chat).
- **Keyboard:** the arrow keys pick a square, Enter plays it, Esc clears the pick.
- **Join game:** enter the code, or open the host's **Copy link** link (`join.html?code=123456`), which messaging apps preview as "Join my game of Ultimate Tic Tac Toe".
- **Lobby:** open games waiting for anyone to join (while the host has the page open), and live games whose players allowed watching. Private games never appear.
- **Several games at once:** the **×** at the top of a game takes you back to the home screen without leaving it. **Your games** on the home screen lists every game you're playing on that device (yours to move first, with a **Play** button), and each keeps its live connection, so the games carry on while you're in another one or anywhere else in the app. When something happens in a game you're not looking at (your opponent moves, joins, offers a draw, sends a chat message, or the game ends), a pop-up at the top of the screen says so, with **Go to game**. While the app is open that replaces the "your turn" notification; once it's closed, the notification opens that game. Finished games stay in the list until you open and close them, or remove them with ×.
- **Looking back:** the slider under the board steps through the moves played so far in the game you're in (or watching); when it isn't your turn, ← and → do it too. The board shows that position until you go back to the current move.
- **No playing yourself:** you can't join your own game: not with the same account, and not from the device that started it (the page keeps a random device id for this, sent only when starting or joining a game). Logged in, you always join under your username ("Joining as …"); without an account you type a name, which can't be anyone's username in any capitals (checked as you type).
- **Nobody moves until both are in:** the board stays locked for both players until the opponent has joined.
- **Leaving:** a player who leaves a game in progress forfeits, and the other player is shown the win.

## The old version

Before November 2026 the site ran on GitHub Pages and a relay Worker stored each game and chat as branches in this repo. That code (the old `worker/`, `css/` and `js/`) has been removed; the top-level `index.html` and `join.html` now only redirect old links to the new site. An exact copy of the old version is on the branch `backup/before-cloudflare`. If the old relay Worker is still deployed on Cloudflare, delete it and revoke its GitHub token (see [`SECURITY.md`](SECURITY.md)).
