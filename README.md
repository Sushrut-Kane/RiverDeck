# ♠ Riverdeck

**Fair-dealt poker in your browser.** Play solo against five honest AI opponents,
or **online with friends** — share a game code, and anyone who enters it joins your
table (any empty seats fill with AI). One cryptographic shuffle per hand, real hand
rankings, and AI that decides from its *own* cards — never yours, never the deck,
never rigged.

No accounts, no sign-in, no money, no tracking. Open `index.html` to play solo, or
run the tiny server to play with friends.

---

## Features

- **Six-handed poker** — you plus five computer opponents.
- **Online multiplayer** — pick *Play with friends*, share a **game code**, and
  friends who type the same code sit at your table. Empty seats are filled with
  AI, so one friend (or none) is enough to start. No accounts or sign-in — just a
  code, saved server-side for the life of the room.
- **Provably fair dealing** — a single Fisher–Yates shuffle per hand driven by
  `crypto.getRandomValues` (with rejection sampling, so no modulo bias). Cards are
  dealt once and never changed or peeked at.
- **Real hand evaluation** — every ranking from high card to straight flush,
  with correct kickers, split pots, and the Ace-low "wheel" straight.
- **Range-aware, hard-to-read AI** — each opponent models every other player's
  1,326 possible holdings from their public betting and learned tendencies
  (VPIP, PFR, 3-bet, fold-to-bet, aggression, and bluffs *shown* at showdown),
  then runs a Monte-Carlo rollout that deals opponents hands from those ranges.
  Fold / call / bet / raise are scored by expected value: fold equity, equity
  when called, position, implied and reverse-implied odds, stack-to-pot ratio,
  side-pot caps, and ICM pressure late in the tournament.
- **Balanced, unpredictable betting** — bets mix value and bluffs in the right
  ratio for their size (more bluffs on earlier streets, fewer into a crowd), strong
  hands sometimes check to trap, and value and bluffs use the same bet sizes. A
  bet no longer means "the AI has it". Bluffs prefer missed draws and nut blockers,
  and barrels follow a multi-street plan.
- **Real preflop ranges** — a 169-hand equity table drives position-based opening,
  3-bet/4-bet, blind-defence and squeeze ranges, plus Nash-style push/fold when short.
- **Distinct table personalities** — tight-aggressive, loose-aggressive,
  calling-station, maniac, and tricky-regular opponents use the same fair card
  information but differ in looseness, aggression, bluffing, calling, trapping and
  how hard they exploit you. Big losses can briefly put them on tilt.
- **Difficulty levels** — Easy / Normal / Hard change how carefully the AI thinks
  (rollout budget, how much it learns from you), never what it can see.
- **Explainable decisions** — expand **Developer: AI decisions** under the
  table to inspect each AI's equity, pot price, fold equity, the EV of every
  option it considered, and its read of each opponent's range.
- **Complete betting rules** — blinds, four streets, check / call / bet / raise /
  fold, all-in with correct **side pots**, dealer-button rotation, and elimination
  down to one winner.
- **Mobile-first UI** — responsive layout with a thumb-friendly sticky action bar;
  works on Android and iPhone (safe-area aware) as well as desktop.

## Tech

Plain **HTML + CSS + vanilla JavaScript**, zero build tooling. Solo play has **zero
dependencies** and runs from `file://`. Online play adds a **dependency-free Node
server** (`server.js`) that uses only Node's built-in modules.

| File | Purpose |
|------|---------|
| `index.html`   | Markup and script loading |
| `style.css`    | All styling (mobile-first, responsive) |
| `deck.js`      | Cards, fair 52-card deck, unbiased shuffle |
| `evaluator.js` | 5- and 7-card hand ranking |
| `ai.js`        | Opponent AI: ranges, equity, EV, balanced strategy |
| `cards-ui.js`  | Shared card dealing / reveal animations |
| `game.js`      | Offline game engine + rendering |
| `online.js`    | Lobby + online table (client) |
| `server.js`    | Tiny HTTP + JSON API server for online rooms |
| `engine.js`    | Server-side multiplayer poker engine |
| `shared-node.js` | Loads `deck`/`evaluator`/`ai` for the server, unchanged |
| `selfplay.js`  | AI-vs-AI benchmark: win rates, styles, predictability |

Run the tests with `npm test`, and benchmark the AI with `npm run selfplay`
(or `node selfplay.js 3000 hard`).

## Run locally

**Solo (offline):** just open `index.html` in any modern browser (double-click it,
or drag it into a browser window) and choose **Play vs AI · offline**.

**Online with friends:** run the built-in server (Node 18+), then open the printed
URL:

```bash
node server.js
# Riverdeck server running at http://localhost:3000
```

Choose **Play with friends · online**, enter a **game code** (make one up), and
share it. Anyone who opens the same server URL and types the same code joins your
table; leftover seats become AI. Rooms live in memory on the server — no database,
no accounts.

- **On Windows**, you can just **double-click `start-server.cmd`** instead of using
  a terminal. Keep the window it opens running while you play.
- **On the same Wi-Fi?** The room screen shows the exact `http://…` address to give
  friends — they open that and type the code.
- **Friends somewhere else?** Put the server online (see **Deploy** below).

## Deploy

**Play with friends over the internet** by putting the server on a free, always-on
host. This repo includes a **[`render.yaml`](render.yaml)** blueprint for
[Render](https://render.com):

1. Sign in to Render with GitHub.
2. **New + → Blueprint →** pick the RiverDeck repo → **Apply**.
3. Open the public URL Render gives you, share the game code, and friends join
   from anywhere. (Railway, Fly.io, or any VPS work too — just run `node server.js`.)

Vercel's static hosting is great for **solo** play but can't run the room server.

### Static (solo) on Vercel

This is a static site, so Vercel needs **no build**.

**Option A — Git (recommended)**

1. Push this folder to a new GitHub repo.
2. In [Vercel](https://vercel.com/new), **Import** the repo.
3. Settings: **Framework Preset = Other**, **Build Command = _(empty)_**,
   **Output Directory = `./`**. Click **Deploy**.

**Option B — Vercel CLI**

```bash
npm i -g vercel
vercel        # preview deploy
vercel --prod # production deploy
```

Once deployed, open the URL on your phone and use **Add to Home Screen** for a
full-screen, app-like experience.

## How to play

Standard community-card poker (Texas Hold'em rules):

1. Everyone is dealt two private **hole cards**; blinds are posted.
2. Betting rounds happen **pre-flop**, then after the **flop** (3 cards), the
   **turn** (1 card), and the **river** (1 card).
3. On your turn use the bottom bar to **Fold**, **Check/Call**, **Raise**
   (slider or number), or go **All-In**.
4. At showdown the best five-card hand wins; ties split the pot. Run out of chips
   and you're eliminated — last player standing wins.

## Fair by design

Riverdeck's whole point is honesty:

- The deck is shuffled **once** per hand and dealt from the top; nothing is
  reordered mid-hand.
- No player — including every AI — can see another player's hole cards or the
  undealt deck.
- Opponent decisions come from **their own cards, the public betting, and hands
  actually shown at showdown** (mucked hands stay secret), so outcomes are
  neither rigged for nor against you.
- **Online, the server sends each player only their own hole cards** — never
  anyone else's — until showdown, so the same fairness holds across the network.

## Rename it

Riverdeck is a placeholder name — it's your project. To rebrand, change the title
and heading in `index.html`, the header comment in `game.js`, and the `name` in
`package.json`.

## Disclaimer

Play-money only. Riverdeck is a game for entertainment; it is **not** a gambling
product and involves no real currency.

## License

[MIT](LICENSE) © 2026 Your Name
