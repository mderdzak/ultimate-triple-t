# Notes for Claude

## No "What's new" pop-up

The owner removed the "What's new" pop-up and the "What's new" link in the footer. Don't add
them back, or any other update notes players see, unless the owner asks.

## Always merge

The owner wants every pull request merged as soon as it's ready: open it, then merge it right
away (after testing), without waiting to be asked. Tell the owner it's merged and what to check.

## Other conventions

- Every versioned file (`?v=`) that changes needs its number bumped wherever it's imported.
- Comments and UI text are plain English for non-programmers; keep the README in step with
  features.
- Run locally: `cd server && npm install && npx wrangler dev`, and `cd site && python3 -m
  http.server 8124` (the site talks to the local server on localhost).
