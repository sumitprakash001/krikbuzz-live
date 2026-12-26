'use strict';
const db = require('./db');
const { inningsCard } = require('./cricket');

const q = {
  match: db.prepare('SELECT * FROM matches WHERE id = ?'),
  matches: db.prepare('SELECT * FROM matches ORDER BY created_at'),
  insertMatch: db.prepare('INSERT OR IGNORE INTO matches (id,title,team_a,team_b,venue,overs,created_at) VALUES (?,?,?,?,?,?,?)'),
  lastBall: db.prepare('SELECT data, commentary FROM balls WHERE match_id = ? ORDER BY seq DESC LIMIT 1'),
  since: db.prepare('SELECT data, commentary FROM balls WHERE match_id = ? AND seq > ? ORDER BY seq'),
  sinceLimit: db.prepare('SELECT data, commentary FROM balls WHERE match_id = ? AND seq > ? ORDER BY seq LIMIT ?'),
  range: db.prepare('SELECT data, commentary FROM balls WHERE match_id = ? AND seq > ? AND seq < ? ORDER BY seq'),
  game: db.prepare('SELECT data, commentary FROM balls WHERE match_id = ? AND game = ? ORDER BY seq'),
  innings: db.prepare('SELECT data, commentary FROM balls WHERE match_id = ? AND innings = ? ORDER BY seq'),
  maxSeq: db.prepare('SELECT COALESCE(MAX(seq),0) AS s FROM balls WHERE match_id = ?'),
  insertBall: db.prepare('INSERT INTO balls (match_id,seq,game,innings,over_no,data,commentary,created_at) VALUES (?,?,?,?,?,?,NULL,?)'),
  setCommentary: db.prepare('UPDATE balls SET commentary = ? WHERE match_id = ? AND seq = ?'),
  overStarted: db.prepare('SELECT 1 FROM balls WHERE match_id = ? AND innings = ? AND over_no >= ? LIMIT 1'),
  summaries: db.prepare('SELECT data FROM innings_summaries WHERE match_id = ? ORDER BY innings DESC LIMIT 8'),
};

const parse = (row) => {
  const b = JSON.parse(row.data);
  b.commentary = row.commentary || null;
  return b;
};

const store = {
  getMatch: (id) => q.match.get(id),
  listMatches: () => q.matches.all(),
  ensureMatch(m) {
    q.insertMatch.run(m.id, m.title, m.teamA, m.teamB, m.venue || null, m.overs || 20, Date.now());
    return q.match.get(m.id);
  },
  lastBall(matchId) {
    const r = q.lastBall.get(matchId);
    return r ? parse(r) : null;
  },
  ballsSince(matchId, since = 0, limit) {
    const rows = limit ? q.sinceLimit.all(matchId, since, limit) : q.since.all(matchId, since);
    return rows.map(parse);
  },
  ballsBetween: (matchId, after, before) => q.range.all(matchId, after, before).map(parse),
  gameBalls: (matchId, game) => q.game.all(matchId, game).map(parse),
  inningsBalls: (matchId, innings) => q.innings.all(matchId, innings).map(parse),
  /** Insert with seq assigned inside a transaction (single writer per match, safe across processes). */
  insertBall: db.transaction((matchId, ball) => {
    const seq = q.maxSeq.get(matchId).s + 1;
    ball.seq = seq;
    q.insertBall.run(matchId, seq, ball.game, ball.innings, ball.over, JSON.stringify(ball), ball.ts);
    return ball;
  }),
  setCommentary: (matchId, seq, text) => q.setCommentary.run(text, matchId, seq),
  overStarted: (matchId, innings, over) => !!q.overStarted.get(matchId, innings, over),
  summaries: (matchId) => q.summaries.all(matchId).map((r) => JSON.parse(r.data)),
};

// Small cache: match state only changes when a ball lands.
const stateCache = new Map();

/** Full live state of a match, derived from stored balls. */
store.matchState = function matchState(matchId) {
  const match = q.match.get(matchId);
  if (!match) return null;
  const last = store.lastBall(matchId);
  const key = last ? `${last.seq}:${last.commentary ? 1 : 0}` : 'none';
  const hit = stateCache.get(matchId);
  if (hit && hit.key === key) return hit.state;

  const base = {
    match: { id: match.id, title: match.title, teamA: match.team_a, teamB: match.team_b, venue: match.venue, overs: match.overs },
    lastSeq: last ? last.seq : 0,
  };
  let state;
  if (!last) {
    state = { ...base, status: 'upcoming', game: 1, innings: [], current: null, prediction: { innings: 1, over: 0, open: true }, recentBalls: [] };
  } else {
    const balls = store.gameBalls(matchId, last.game);
    const byInnings = new Map();
    for (const b of balls) {
      if (!byInnings.has(b.innings)) byInnings.set(b.innings, []);
      byInnings.get(b.innings).push(b);
    }
    const cards = [...byInnings.values()].map(inningsCard);
    const current = cards[cards.length - 1];
    state = {
      ...base,
      status: last.result ? 'result' : current.complete ? 'innings_break' : 'live',
      game: last.game,
      innings: cards,
      current,
      result: last.result || null,
      prediction: predictionWindow(last, match.overs),
      recentBalls: balls.slice(-12),
    };
  }
  stateCache.set(matchId, { key, state });
  return state;
};

/** Which over fans can currently predict. Overs are 0-based, as in ball.over. */
function predictionWindow(last, overs) {
  if (last.inningsEnd) return { innings: last.innings + 1, over: 0, open: true };
  const nextOver = last.over + 1; // the over in progress is locked
  if (nextOver >= overs) return { innings: last.innings, over: null, open: false };
  return { innings: last.innings, over: nextOver, open: true };
}
store.predictionWindow = predictionWindow;

module.exports = store;
