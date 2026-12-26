# Architecture

Krikbuzz Live is one Node.js process that serves the web client, the REST API and the WebSocket hub, and runs the ball simulator. A ball is stored with its sequence number before anyone sees it; AI work happens after the broadcast, so the live feed never waits. With Redis, several processes share one event stream and only one of them runs the simulator.

## Diagram

```mermaid
flowchart LR
  subgraph Server["Node.js instance"]
    SIM["Simulator<br/>(leader only)"] --> PIPE["Ball pipeline<br/>store, seq, score over"]
    PIPE --> DB[("SQLite<br/>balls, users,<br/>predictions, chat")]
    PIPE --> BUS["Event bus"]
    PIPE -. async .-> AI["LLM: commentary,<br/>innings summary"]
    AI -. later event .-> BUS
    API["REST API<br/>auth, predict,<br/>chat, ask"] --> DB
    API --> BUS
    BUS --> HUB["WebSocket hub<br/>snapshot, replay, live"]
  end
  BUS <-->|"pub/sub (G1)"| REDIS[("Redis")]
  HUB -->|"ball, commentary,<br/>chat, leaderboard"| FANS["Fans' browsers"]
  FANS -->|"HTTPS"| API
```

### What happens when a ball is bowled

1. The simulator generates the delivery (outcome, strike rotation, bowler rules) and attaches the new score.
2. The pipeline inserts it in a transaction that assigns `seq = MAX(seq) + 1`, then publishes it on the bus.
3. Every hub sends it to every connected fan of that match.
4. If the over is complete, predictions for it are scored and the new leaderboard is published.
5. In the background: commentary is generated and sent as a `commentary` event, and an innings summary is written when an innings ends.

### Reconnecting without missing a ball

```mermaid
sequenceDiagram
  participant C as Client (last seq 41)
  participant H as WebSocket hub
  participant D as SQLite
  C->>H: connect /ws?matchId=demo&since=41
  H->>C: snapshot (full state)
  H->>D: SELECT balls WHERE seq > 41
  D-->>H: balls 42..47
  H->>C: ball 42 ... ball 47, replay_done
  Note over H: socket joins the live room only now
  H->>C: live ball 48, 49 ...
```

The replay read is synchronous, so no live event can land between the replay and joining the room. Each connection also remembers the highest `seq` it sent: a live ball at or below it is dropped, and a ball that skips ahead triggers a back-fill from the database first.

## Data model

| Table | Columns | Notes |
|---|---|---|
| `users` | id, email (unique), name, password_hash, role (`fan` \| `admin`), created_at | bcrypt hashes; role checked on every request |
| `matches` | id, title, team_a, team_b, venue, overs, created_at | `demo` is created on boot |
| `balls` | match_id, seq, game, innings, over_no, data (JSON), commentary, created_at | Primary key (match_id, seq). `data` holds the full ball including its score snapshot |
| `predictions` | id, match_id, user_id, innings, over_no, bucket, points, created_at | Unique (match_id, user_id, innings, over_no): one call per fan per over |
| `over_results` | match_id, innings, over_no, runs, bucket, scored_at | Primary key per over, so scoring runs once |
| `chat` | id, match_id, user_id, name, text, created_at | Only messages that passed moderation |
| `innings_summaries` | match_id, innings, data (JSON), created_at | Summary + 3 highlights |
| `push_subscriptions` | endpoint, user_id, match_id, data, created_at | Web Push targets for wicket alerts |
| `kv` | k, v | VAPID keys and the generated JWT secret |

The scoreboard is never stored as its own table. It is derived from the ball log (`cricket.js`), and each ball also carries the score after it, so clients can render the scoreboard from the stream alone.

## Code map

| Path | Responsibility |
|---|---|
| `server/simulator.js` | Ball generation, innings and game transitions, leader election |
| `server/pipeline.js` | Store, publish, score, then async AI and push |
| `server/store.js`, `server/db.js` | All SQL; sequence numbers; transactions |
| `server/cricket.js` | Pure scorecard maths |
| `server/hub.js`, `server/bus.js` | WebSocket fan-out; in-process or Redis transport |
| `server/predictions.js`, `server/chat.js`, `server/auth.js` | Feature logic |
| `server/ai/` | LLM client, commentary, moderation, Ask, summaries |
| `public/` | Web client and service worker |
| `test/`, `scripts/` | End-to-end tests, ball recount, scale test |

## Trade-offs and known limits

| Decision | Why | Cost / what I'd do next |
|---|---|---|
| SQLite instead of Postgres | Zero setup for reviewers; WAL handles two processes on one host | Not for many hosts. All SQL is in `db.js` and `store.js`, so a Postgres swap is contained |
| Score stored on every ball | Scoreboard correct to the ball, renderable from the stream | Slight duplication; a recount script verifies it matches the log |
| One process for API, hub and simulator | Simple to run and deploy | At larger scale, split the simulator into a worker and run hubs separately |
| Simulator leader via a Redis lock (8 s TTL) | Exactly one writer, so `seq` stays gap-free | A crashed leader means up to ~8 s with no balls; a clean shutdown hands over at once. Next: shorter TTL with faster renewal |
| Code answers common Ask questions; LLM only for the rest, with a number check | Never invents a number; works without a key | Unusual phrasings may be refused without a key |
| Word-list moderation plus LLM | Instant, works offline | The list misses new spellings; the LLM covers them when a key is set |
| Plain JavaScript client, no framework | No build step; fast on low-end phones | Harder to grow into a large app |
| Free hosting (Render free plan) | Costs nothing | Sleeps after 15 min idle (about a minute to wake) and starts with a fresh database after restarts; test logins are re-created on boot |
| Presence count per instance | Simple | "N watching" counts only that server's sockets; next: keep counts in Redis |
