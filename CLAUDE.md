# Notes for Claude

## Every update gets a "What's new" entry

The owner wants a pop-up after every update listing what it added, so players (and the owner)
know they're on the latest version. Whenever you open a pull request that changes anything a
player can see or use, in the same pull request:

1. Add an entry at the **top** of `RELEASES` in `site/js/whatsnew.js`:
   - `id`: today's date, `'YYYY-MM-DD'`; if an entry with that date already exists, add `.2`,
     `.3`... (`'2026-11-22.2'`). Never reuse an id: the id is what makes the pop-up show again.
   - `date`: today's date, `'YYYY-MM-DD'`.
   - `items`: one `[title, description]` pair per new feature or visible fix, in plain words a
     player understands (no file names, no code). Short title, one or two sentences.
2. Bump the `?v=` on the `whatsnew.js` import in `site/js/app.js`, and the `?v=` on
   `js/app.js` in `site/index.html` (and on any other file you changed), so installed apps
   fetch the new version instead of a cached one.

Changes players can't see (server-only refactors, docs, tests) don't need an entry.

## Always merge

The owner wants every pull request merged as soon as it's ready: open it, then merge it right
away (after testing), without waiting to be asked. Tell the owner it's merged and what to check.

## Other conventions

- Every versioned file (`?v=`) that changes needs its number bumped wherever it's imported.
- Comments and UI text are plain English for non-programmers; keep the README in step with
  features.
- Run locally: `cd server && npm install && npx wrangler dev`, and `cd site && python3 -m
  http.server 8124` (the site talks to the local server on localhost).
