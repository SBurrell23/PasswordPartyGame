# Password — party game

A 4-player party game in the spirit of *Password*: clue givers see a secret
word and give one-word clues; guessers answer out loud; the app keeps score.

**Play:** https://password-party.sburrell23.workers.dev

## How it works

Everything runs on Cloudflare (free plan):

- **Worker** (`src/worker.js`) serves the site from `public/` and routes traffic.
- **Durable Object** (`src/room.js`), one per game room, runs the game engine
  (`src/game.js`), saves state after every change, and talks to every phone
  over a WebSocket. Guessers never receive the live word.
- **Browser** (`public/js/`) just renders what the room sends and sends taps.

Abuse protection: per-IP limits (in `wrangler.jsonc`) on creating lobbies,
connecting, and — strictest — trying room codes that don't exist.

Because the game lives on the server, any phone (including the host's) can
lock, lose signal or reload and come straight back into its seat.

```
public/            static site (index.html, css, js, sounds)
src/worker.js      Worker entry: /api/rooms, /ws/<CODE>, static assets
src/room.js        Durable Object: one game room
src/game.js        game rules (server-side only)
src/words.js       generated from eff_large_wordlist.txt
test/              engine tests (npm test)
gh-pages/          redirect from the old GitHub Pages URL
```

## Develop

Requires Node 22.12+.

```sh
npm install
npm run dev        # http://localhost:8787 (open several tabs to play)
npm test           # game-engine tests
```

Edited `eff_large_wordlist.txt`? Regenerate the server's copy:

```sh
npm run words
```

## Deploy

```sh
npx wrangler login # once
npm run deploy     # runs the tests, then deploys to Cloudflare
```

No secrets or API tokens are needed in this repo; deploys use your local
`wrangler login`.

## Using a custom domain

The app never hard-codes its domain, so switching is a config change only:

1. Add the domain to your Cloudflare account.
2. In `wrangler.jsonc`, uncomment the `routes` block and put in your hostname.
3. `npm run deploy`.
4. Optional: set `"workers_dev": false` to retire the `.workers.dev` URL, and
   update the redirect target in `gh-pages/index.html` + `gh-pages/404.html`.

## Credits

Word list by the EFF (CC BY 3.0 US).
