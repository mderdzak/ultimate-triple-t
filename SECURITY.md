# Security

## Reporting a problem

If you think you've found a security issue, please report it privately through the site's
[feedback form](https://forms.gle/Hr88gu3oVYAp1Anb8) instead of opening a public issue. Say what you
found and how to reproduce it. Please don't test against other players' accounts or try to take the
site down.

The player-facing summary is on the site at [`privacy.html`](site/privacy.html).

## How the site is protected

**Where data lives.** Everything is in Cloudflare Durable Objects with private SQLite storage
(`server/`). Nothing about players, games or chats is ever written to this GitHub repository, and
its history contains no game data or secrets.

**Accounts** (`server/src/accounts.js`, rules in `site/js/rules.js`)
- No email is collected. Usernames are 3–20 of `A–Z a–z 0–9 _`, unique ignoring case, and names
  that could pass for the site (admin, support, moderator, …) are reserved.
- Passwords: PBKDF2-HMAC-SHA256, 600,000 rounds (six chained 100,000-round calls, the most Workers
  allow per call), with a random 16-byte salt per user. Older 100,000-round hashes are upgraded the
  next time that player logs in. Comparisons are constant-time, and an unknown username costs the
  same work as a wrong password.
- New passwords: at least 10 characters, not mostly one character, not only digits, not
  containing the username, and not a common password or keyboard run.
- Sign-in tokens: 192 random bits, stored only as SHA-256 hashes. They expire after 90 days
  unused or a year at most. Changing your password ends your other sign-ins, and
  "Log out everywhere" ends them all.
- Rate limits are stored in SQLite (they survive restarts and deploys):
  - 8 wrong passwords per username and 24 per address in 15 minutes
  - 5 sign-ups per address an hour (15 a day), 300 sign-ups an hour in total
  - 30 friend requests an hour
  - limits on messages, searches and data downloads
- Blocking: a blocked player can't send requests, message you, find you in search or join your
  games, and a block isn't revealed to them.
- Players can download all their data (never including hashes or tokens) and delete their
  account.
- Notifications (`server/src/webpush.js`): standard Web Push, built on WebCrypto with no
  libraries.
  - The signing key (VAPID, P-256) is made inside the Accounts object and never leaves it.
  - Each notification is encrypted for one device (RFC 8291), so the push service can't read it.
  - Pushes only go to the browsers' push services (Apple, Google, Mozilla, Microsoft; HTTPS
    only), never to any other address.
  - Each device's subscription is tied to the sign-in that made it, so logging out stops it.
    Expired ones are deleted.
  - The service worker only ever opens pages of this site from a notification.

**Game server** (`server/src/index.js`, `server/src/guard.js`)
- Only the site's own origins get CORS headers or may open WebSockets. Pages on localhost are
  only accepted by a server that is itself running locally.
- Per-address limits (Guard object) on looking up and joining games by code (so private game codes
  can't be brute-forced), starting games, opening sockets and public reads. IP addresses are never
  stored: limits use a keyed HMAC of the address (IPv6 cut to its /64), deleted within a day.
- Request bodies over 16 KB are refused, every field is type- and length-checked, and socket
  messages over 2 KB are ignored. Control characters and invisible direction-override characters
  are stripped from names and messages.
- Sign-in and game tokens are sent in the `Authorization` header or the WebSocket sub-protocol
  header, never in URLs (so never in logs).
- Every response carries `Cache-Control: no-store`, `nosniff`, `no-referrer`, `X-Frame-Options:
  DENY`, HSTS and a deny-everything CSP.
- Rating integrity: games left or drawn by agreement before move 4 aren't rated, and a pair of
  players gets at most 5 rated games a day.

**Website** (`site/`, headers in `site/_headers`)
- Strict Content-Security-Policy:
  - scripts, styles, fonts and images only from the site itself
  - no inline scripts or styles
  - connections only to the game server
  - `frame-ancestors 'none'`
  - Trusted Types, so no string can ever become HTML or script. The one policy (`utt-sw`) only
    allows the address of the app's own service worker, `sw.js`
- The code has no `innerHTML` or `eval`. Every name and message is rendered as text.
- The service worker (`site/sw.js`) never touches requests to the game server. It only keeps the
  site's own versioned files and the offline screen.
- No third parties at all: fonts are self-hosted (`site/fonts/`, SIL OFL), and there are no
  analytics, ads, cookies or CDNs.
- HSTS, `no-referrer`, `nosniff`, COOP/CORP, and a Permissions-Policy that turns off camera,
  microphone, location, payments and the like.

## Checklist for the owner (things only you can do)

These need access to your accounts, so they couldn't be done from the code.

1. **Delete the old relay Worker.** In the Cloudflare dashboard → Workers & Pages, delete the
   Worker named `ultimate-triple-t` (the old one; the game server is `ultimate-triple-t-server`, and
   the site is the Pages project). Its code has been removed from this repo, but a deployed copy
   keeps running, with a cron every minute and a GitHub token.
2. **Revoke that GitHub token.** GitHub → Settings → Developer settings → Personal access tokens:
   delete the token you made for the relay (it could write to this repository).
3. **Turn on two-factor authentication** for your GitHub and Cloudflare accounts. Anyone with
   either could change the live site.
4. **Protect `main`** (optional): a ruleset requiring pull requests for `main`. On a private
   repository GitHub only enforces rulesets with a paid plan (GitHub Pro), so with a free account
   two-factor authentication (step 3) is what keeps anyone else from pushing.
5. **Turn on GitHub's security alerts.** Settings → Advanced Security: Dependabot alerts,
   malware alerts and Dependabot security updates. (Secret scanning isn't offered for private
   repositories on the free plan; this repository's history was checked and holds no secrets.)
6. **GitHub Pages** (optional): if it's still on for this repo, its pages now just redirect to the
   real site. You can turn it off under Settings → Pages.
7. **Bigger floods** (optional): the free plan allows 100,000 requests a day. The per-address
   limits stop one address, but a large botnet could still use up the daily allowance until the
   next day. Moving the domain's DNS to Cloudflare would let you add a free rate-limiting rule;
   the $5 Workers plan removes the daily cap.
