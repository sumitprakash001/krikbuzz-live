# Krikbuzz Live

A real-time cricket match centre for fans on their phones: a live scoreboard correct to the ball, ball-by-ball commentary, over-by-over predictions with a live leaderboard, moderated fan chat, and "Ask the match". A built-in simulator keeps a T20 match (`demo`) live forever, one ball every 2.5 seconds.

**Live demo:** <add your deployed URL here>
**Architecture:** see [ARCHITECTURE.md](ARCHITECTURE.md)

**Stack:** Node 22.13+, Express 5, `ws` WebSockets, SQLite (Node's built-in `node:sqlite`, WAL mode), optional Redis pub/sub, any Gemini / Groq / OpenRouter / OpenAI-compatible LLM. The web client is plain HTML, CSS and JavaScript (no build step), mobile-first, with a PWA service worker.

## Setup

Requires Node.js 22.13 or newer. Nothing is compiled during install, on Windows, macOS or Linux.

```bash
npm install
cp .env.example .env      # optional: add an LLM key, change test logins
npm start                 # http://localhost:8080
npm test                  # end-to-end tests against a real server on a temporary database
```

Other scripts:

| Command | What it does |
|---|---|
| `npm run verify:balls` | Recounts every stored ball independently and checks every score, over and run rate |
| `npm run test:scale` | Checks two Redis-connected instances (see "Scale-out" below) |

Open the app at http://localhost:8080. VS Code Live Server also works while `npm start` is running: the page finds the API on its own origin or on `http://localhost:8080`, or at `?api=http://host:port`.

### Environment variables (`.env.example`)

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | 8080 | HTTP + WebSocket port |
| `DB_PATH` | `./data/krikbuzz.db` | SQLite file (shared by all instances on one host) |
| `JWT_SECRET` | generated | Leave unset: a random secret is created on first boot and stored in the database |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | see test logins | Admin account, created on boot if missing |
| `DEMO_FAN_EMAIL`, `DEMO_FAN_PASSWORD` | see test logins | Demo fan account, created on boot if missing |
| `BALL_INTERVAL_MS` | 2500 | Simulator pace (capped at 3000) |
| `OVERS_PER_INNINGS` | 20 | Match length |
| `REDIS_URL` | – | Turns on Redis pub/sub, shared rate limits and simulator leader election |
| `GROQ_API_KEY` / `GEMINI_API_KEY` / `OPENROUTER_API_KEY` | – | Any one turns on the LLM; the provider is inferred |
| `LLM_PROVIDER`, `LLM_API_KEY`, `LLM_BASE_URL`, `LLM_MODEL` | – | Any OpenAI-compatible endpoint |
| `SIMULATOR` | on | `off` disables the auto simulator |

No secrets are committed: `.env` and `data/` are in `.gitignore`.

## Test logins

| Role | Email | Password |
|---|---|---|
| Admin | `admin@krikbuzz.local` | `admin12345` |
| Fan | `fan@krikbuzz.local` | `fan12345` |

Both are created on every boot if missing. Anyone can also sign up; sign-up always creates a fan. The role is decided on the server and read from the database on every request.

Admin-only: `POST /api/matches/demo/simulate` with `{"action":"stop"}`, `{"action":"start"}` or `{"action":"step","count":6}`.

## Feature status

| Requirement | Status | Notes |
|---|---|---|
| M1 Auth and roles | Done, tested | bcrypt + JWT bearer; fan and admin enforced on the server |
| M2 Live feed and scoreboard | Done, tested | Every ball stored with `seq`; overs count legal balls only; 1,000+ balls recounted with zero errors |
| M3 Realtime fan-out and replay | Done, tested | Under 1 s to 5 clients in tests; reconnect with `since` replays missed balls in order, no gaps or duplicates |
| M4 Predictions | Done, tested | Locked at the over's first ball, one per fan per over, 10 / 3 / 0 points, live leaderboard |
| M5 Fan chat | Done, tested | 5 messages per 10 s (429), moderation blocks abuse (422), English and Hinglish |
| M6a AI commentary | Done | One line per ball, from that ball's data only, sent after the ball so the feed never waits; template fallback without a key |
| M6b Ask the match | Done, tested | Common questions answered from stored data; LLM answers are discarded if they contain a number not in the data; refuses what the data can't answer |
| M7 Product quality | Done | Mobile-first, loading / empty / error / offline states, keyboard tabs, skip link, screen-reader announcements |
| G1 Two instances with Redis | Done, tested | Pub/sub fan-out, shared rate limit, one simulator leader with failover |
| G2 AI innings summary | Done | 3 highlights from data + AI-written summary when a key is set |
| Bonus: wicket push | Built | Web Push (VAPID); needs HTTPS or localhost |
| Bonus: offline scorecard (PWA) | Built | Service worker caches the app and last scorecard |
| Bonus: voice Ask | Built | Web Speech API (Chrome, Edge); answer is read aloud |

Known limits are listed in [ARCHITECTURE.md](ARCHITECTURE.md#trade-offs-and-known-limits).

## Scale-out (G1)

```bash
redis-server &
REDIS_URL=redis://127.0.0.1:6379 INSTANCE_ID=server-1 PORT=8081 npm start
REDIS_URL=redis://127.0.0.1:6379 INSTANCE_ID=server-2 PORT=8082 npm start
npm run test:scale
```

On Windows PowerShell, set each variable with `$env:NAME="value";` before `npm start`. `docker compose up --build` runs Redis, two instances and an nginx load balancer on :8080.

## Deploy

`render.yaml` deploys to Render as a Blueprint: create a new Blueprint from this repo, then set `GROQ_API_KEY` (or another LLM key) in the dashboard. Any host that runs a long-lived Node process with WebSockets works; serverless platforms do not, because the simulator and WebSocket hub must stay running.

## API contract

| Method | Path | Notes |
|---|---|---|
| GET | `/api/health` | `{ "status": "ok" }` |
| POST | `/api/auth/signup` | `{email,password,name}` → `201 { token, user }` (409 duplicate, 400 invalid) |
| POST | `/api/auth/login` | `{email,password}` → `{ token, user }` (401 bad credentials) |
| GET | `/api/matches` | Matches with live score |
| GET | `/api/matches/:id` | Full state: both innings' scorecards, current innings, `prediction` window, recent balls |
| GET | `/api/matches/:id/balls?since=<seq>` | `{ balls: [...] }`: every ball with `seq > since`, ascending (optional `limit`) |
| WS | `/ws?matchId=<id>&since=<seq>` | See below |
| POST | `/api/matches/:id/predictions` | Bearer. `{innings, over, bucket}`, bucket `0-5` \| `6-10` \| `11+` → 201; 409 locked or duplicate; 400 invalid |
| GET | `/api/matches/:id/predictions/me` | Bearer. Your calls + current window |
| GET | `/api/matches/:id/leaderboard` | `{ leaderboard: [{userId,name,points,predictions,exact,pending}] }` |
| GET/POST | `/api/matches/:id/chat` | POST is Bearer `{text}` → 201; **422** moderation block; **429** rate limit (+`Retry-After`) |
| POST | `/api/matches/:id/ask` | `{question}` → `{ answer, source: "data"|"ai"|"refusal", asOfSeq }` |
| GET | `/api/matches/:id/summaries` | AI innings summaries (G2) |
| POST | `/api/matches/:id/simulate` | **Admin only** (401/403 otherwise). `{action:"step",count}` \| `{action:"start",intervalMs}` \| `{action:"stop"}`. Defaults to one step |

**Ball message** (REST and WS are identical): `type:"ball"`, `seq` (1, 2, 3… per match, never reused), `game`, `innings` (keeps increasing across games, so 1–2 is game 1 and 3–4 is game 2), `inningsNo` (1/2), `over` (**0-based**, the cricket way: ball `4.3` has `over: 4, ball: 3`), `ball` (legal balls in the over so far), `batter`, `nonStriker`, `bowler`, `runsBat`, `extras`, `extraType` (`wd|nb|lb|b|null`), `legal`, `boundary`, `wicket`, `wicketKind`, `playerOut`, `runs`, `score {runs, wickets, legalBalls, overs, runRate, target, requiredRate, ballsLeft}`, `crease`, `bowlerFigures`, `overComplete`, `inningsEnd`, `result`, `ts`, `commentary`.

**Prediction numbering:** `over` uses the same 0-based index as `ball.over`. `GET /api/matches/:id` returns `prediction: {innings, over, open}`, which is the next over you can still call. Any over of the current innings whose first ball hasn't been bowled is open. Calls lock the moment that first delivery (legal or not) is stored. After the over, or if the innings ends mid-over, calls are scored: 10 points for the exact bucket, 3 for the adjacent bucket, 0 otherwise.

**WebSocket:** on connect the server sends `snapshot` (full state). If `since` was given, it then replays every stored ball with `seq > since` in order, followed by `replay_done`, then live events. The replay is read synchronously before the socket joins the room, so no live event can slip in between. Each connection also keeps a high-water mark that drops duplicates and back-fills any gap from the database. Other message types: `commentary {seq,text}`, `chat`, `leaderboard`, `over_scored`, `prediction_window`, `innings_summary`, `presence`.

## AI usage log

This project was built with an AI assistant (Claude, by Anthropic) in a chat session, as the brief allows.

| Area | What the AI did | What I did |
|---|---|---|
| Design and code | Proposed the architecture and wrote the server, simulator, client, tests and scripts | Gave the brief and asked for changes |
| Testing | Wrote the end-to-end tests, the ball recount and the scale test; ran them in its workspace | Ran the app on Windows, tested sign-up, predictions, chat, Ask and two Redis instances |
| Bugs found by running it | Fixed each one | Found and reported: `better-sqlite3` failing to build on Windows (switched to built-in `node:sqlite`); page unstyled under Live Server (relative paths + API discovery); sign-in box vanishing on Live Server auto-reload (ignore rules, no page reloads); "bsdk" passing moderation (added Hinglish short forms) |
| UI | Redesigned the look on request | Asked for a less generic design and reviewed it |
| Docs | Drafted README, ARCHITECTURE.md and a code walkthrough | Read them to learn the code |

**AI inside the product (runtime):** an LLM writes ball commentary, moderates chat, answers "Ask the match" and writes innings summaries. Each feature has a non-AI fallback and guardrails: the LLM sees only stored match data, has short timeouts and a circuit breaker, and any Ask answer with a number not found in the data is discarded.
