# 🏓 Ping Rivals

Real-time, **server-authoritative** multiplayer Pong you can play with a friend
anywhere on the internet. Built with **Node.js + Express + Socket.IO** on the
back end and **vanilla JS + Canvas** on the front end (no build step, no
frameworks).

Includes lobby rooms with 4-letter codes, racket upgrades (each with a unique
ability), ball upgrades (each with a gameplay modifier), persistent progression,
a neon aesthetic, particles, and Web Audio sound effects.

---

## Table of contents
- [Quick start (local)](#quick-start-local)
- [How two people connect](#how-two-people-connect)
- [Deploy for free (play across the internet)](#deploy-for-free-play-across-the-internet)
- [Gameplay & progression](#gameplay--progression)
- [How the netcode works](#how-the-netcode-works)
- [Project layout](#project-layout)
- [Tweaking balance](#tweaking-balance)

---

## Quick start (local)

Requires **Node.js 18+**.

```bash
npm install
npm start
```

Then open **http://localhost:3000** in your browser.

To test multiplayer on one machine, open it in **two browser tabs** (or two
different browsers). In tab 1 click **Create Room**, copy the 4-letter code, then
in tab 2 type the code and click **Join Room**. The match starts on a 3-2-1
countdown.

> Want a different port? `PORT=4000 npm start` (PowerShell: `$env:PORT=4000; npm start`).

---

## How two people connect

1. **Player 1** enters a name and clicks **Create Room** → gets a 4-letter code
   (e.g. `KQPR`).
2. **Player 2** enters a name, types that code, and clicks **Join Room**.
3. When both are connected the match auto-starts with a countdown.

- **Left paddle = Player 1 (room creator)**, **right paddle = Player 2**.
- Controls: **W/S** or **↑/↓** to move, **SPACE** for your racket ability.
- On a laptop/desktop both players just need the same URL (your deployed site,
  or both on the same LAN pointing at the host's local IP).

### Same network (LAN) without deploying
Find the host machine's local IP (e.g. `192.168.1.20`) and have the second
player open `http://192.168.1.20:3000`. For players on **different** networks,
deploy it (below) — that's the whole point. 🙂

---

## Deploy for free (play across the internet)

This is a standard Node web service. Any host that runs `npm install` then
`npm start` and exposes the `PORT` env var works. Socket.IO uses normal
WebSocket/HTTP, so no special config is needed. Three easy free options:

### Option A — Render (easiest)
1. Push this folder to a GitHub repo.
2. Go to [render.com](https://render.com) → **New** → **Web Service** → connect the repo.
3. Settings:
   - **Build Command:** `npm install`
   - **Start Command:** `npm start`
   - **Instance type:** Free
4. Deploy. Render gives you a public URL like `https://ping-rivals.onrender.com`.
   Share it with a friend — done.

> Render's free tier sleeps after inactivity; the first load may take ~30s to wake.

### Option B — Railway
1. Push to GitHub.
2. [railway.app](https://railway.app) → **New Project** → **Deploy from GitHub repo**.
3. Railway auto-detects Node, runs `npm install` + `npm start`. It injects `PORT`
   automatically (the server already reads `process.env.PORT`).
4. Under **Settings → Networking**, click **Generate Domain** for a public URL.

### Option C — Fly.io
1. Install the CLI and `fly auth login`.
2. From the project root run `fly launch` (accept defaults; no database needed).
   Fly generates a `fly.toml`. Make sure the internal port is **3000** (or set
   `PORT` via `fly secrets set`).
3. `fly deploy`. You'll get a `https://<app>.fly.dev` URL.

### A note on saved stats
Progression is stored in `server/data/players.json`. On free tiers with
**ephemeral filesystems** (Render free, Fly without a volume) this file can reset
on redeploy/restart. That's fine for casual play. To make it durable, attach a
persistent disk/volume and point the app's working dir there, or swap
`server/persistence.js` for a tiny DB (e.g. SQLite/Redis). The persistence
module is deliberately isolated to make that swap easy.

---

## Gameplay & progression

- **Win condition:** first to **11 points**.
- **Hits** (you striking the ball with your paddle) are tracked **per player** and
  persisted by name. They unlock **racket tiers**.
- **Points won** are tracked separately and persisted; they unlock **ball skins**.
- You **equip** an unlocked racket + ball on the start screen and/or in the lobby.

### Ball-selection rule
> The **room creator (Player 1)** decides which ball skin is used for the match.

This is the cleaner of the two options (vs. per-serve negotiation): one ball,
one set of physics, no mid-rally surprises. It's shown on the start screen and
enforced server-side.

### Racket tiers (unlocked by total hits)
| Tier | Racket | Hits | Ability | Effect |
|---|---|---|---|---|
| 1 | Wooden | 0 | — | Normal size & speed |
| 2 | Rubber | 25 | Bounce Boost | Ball leaves your paddle **15% faster** |
| 3 | Carbon | 75 | Wide Guard | Paddle is **25% longer** |
| 4 | Magnet | 150 | Curve Shot | Adds **spin/curve** based on paddle motion at contact |
| 5 | Plasma | 300 | Phase Wall | **SPACE:** paddle → **2× size for 1.5s**, once per point |
| 6 | Quantum | 600 | Time Dilation | **SPACE:** ball → **40% speed for 1s**, once per point |

### Ball tiers (unlocked by total points won)
| Tier | Ball | Points | Modifier |
|---|---|---|---|
| 1 | Classic | 0 | Normal |
| 2 | Speed | 20 | Base ball speed **+10%** |
| 3 | Heavy | 50 | Bounces **resist spin** (counters Curve Shot) |
| 4 | Erratic | 100 | Small **random wobble** on wall bounces |
| 5 | Comet | 200 | **Speeds up each paddle hit** in a rally (resets per point) + trail FX |

---

## How the netcode works

The **server is authoritative**: it owns the ball, collisions, scoring, and all
ability effects. Clients can't desync or cheat the ball because they never
simulate it.

1. **Fixed 60 Hz simulation.** One server loop steps every active room and
   broadcasts a state snapshot to its two players ~60×/sec.
2. **Clients send intent only.** Your client sends a *target Y* for your own
   paddle. The server moves the paddle toward that target at a **capped speed**,
   so a malicious client can't teleport.
3. **Client-side prediction (your paddle).** The client applies the *exact same*
   "move toward target at capped speed" rule locally each frame, so your paddle
   feels instant. A gentle reconcile nudges it toward the server value to avoid
   drift.
4. **Interpolation (ball + opponent).** The client renders ~100 ms in the past
   and lerps between the two surrounding snapshots, hiding network jitter for
   everything it doesn't control.
5. **Authoritative abilities.** SPACE sends an `ability` event; the server
   validates "once per point" and applies the real effect.
6. **Events channel.** Each snapshot carries one-shot events (`hit`, `wall`,
   `score`, `ability`) so the client fires sounds + particles at the right time.
7. **Reconnect handling.** If a player drops mid-match, the match **pauses** and
   the opponent sees `"<name> disconnected — waiting…"` for **30 seconds**. If
   they don't return, the staying player is awarded the win.

See the heavily-commented `server/game.js` (simulation) and `public/game.js`
(prediction/interpolation) for details.

---

## Project layout

```
ping-rivals/
├── package.json            # deps + "start" script
├── README.md
├── .gitignore
├── server/
│   ├── index.js            # Express + Socket.IO, rooms/lobby, 60Hz broadcast loop
│   ├── game.js             # AUTHORITATIVE simulation: physics, collisions, abilities, tier configs
│   ├── persistence.js      # JSON stats store (hits & points won, keyed by name)
│   └── data/players.json   # created at runtime
└── public/
    ├── index.html          # all four screens (start / lobby / game / end)
    ├── style.css           # neon retro styling
    └── game.js             # client: input, prediction, interpolation, render, audio, particles
```

---

## Tweaking balance

All balance knobs are constants at the **top of `server/game.js`** with comments:

- Paddle/ball sizes & speeds: `PADDLE`, `BALL_BASE_SPEED`, `BALL_MAX_SPEED`.
- Ability strengths: `RUBBER_BOOST`, `CARBON_LENGTH`, `MAGNET_SPIN_COEF`,
  `PHASE_SCALE`/`PHASE_LENGTH_MS`, `DILATION_SCALE`/`DILATION_LENGTH_MS`.
- Ball modifiers: `SPEED_BALL_MULT`, `HEAVY_SPIN_MULT`, `ERRATIC_WOBBLE`,
  `COMET_INCREMENT`.
- Unlock requirements: the `RACKETS` and `BALLS` tables (`hits` / `points`).

The client reads tier metadata (names, requirements, descriptions) from the
server, so changing the tables in `game.js` automatically updates the UI — just
keep the shared physics constants at the top of `public/game.js`
(`FIELD`, `PADDLE`, `BALL_R`) in sync with the server if you change dimensions.

Enjoy, and may the best racket win. 🏓
