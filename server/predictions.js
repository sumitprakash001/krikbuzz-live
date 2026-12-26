'use strict';
const db = require('./db');
const store = require('./store');
const { BUCKETS, bucketFor, pointsFor } = require('./cricket');

const q = {
  insert: db.prepare('INSERT INTO predictions (match_id,user_id,innings,over_no,bucket,created_at) VALUES (?,?,?,?,?,?)'),
  forOver: db.prepare('SELECT id, user_id, bucket FROM predictions WHERE match_id = ? AND innings = ? AND over_no = ? AND points IS NULL'),
  setPoints: db.prepare('UPDATE predictions SET points = ? WHERE id = ?'),
  overResult: db.prepare('INSERT OR IGNORE INTO over_results (match_id,innings,over_no,runs,bucket,scored_at) VALUES (?,?,?,?,?,?)'),
  overRuns: db.prepare("SELECT COALESCE(SUM(json_extract(data,'$.runs')),0) AS r FROM balls WHERE match_id = ? AND innings = ? AND over_no = ?"),
  leaderboard: db.prepare(`SELECT u.id AS userId, u.name, SUM(COALESCE(p.points,0)) AS points, COUNT(*) AS predictions,
      SUM(CASE WHEN p.points = 10 THEN 1 ELSE 0 END) AS exact, SUM(CASE WHEN p.points IS NULL THEN 1 ELSE 0 END) AS pending
    FROM predictions p JOIN users u ON u.id = p.user_id WHERE p.match_id = ?
    GROUP BY u.id ORDER BY points DESC, exact DESC, MIN(p.created_at) ASC LIMIT ?`),
  mine: db.prepare('SELECT innings, over_no AS over, bucket, points, created_at AS createdAt FROM predictions WHERE match_id = ? AND user_id = ? ORDER BY innings DESC, over_no DESC LIMIT 30'),
  recentResults: db.prepare('SELECT innings, over_no AS over, runs, bucket FROM over_results WHERE match_id = ? ORDER BY scored_at DESC LIMIT 10'),
};

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const create = db.transaction((matchId, userId, body) => {
  const innings = Number(body.innings);
  const over = Number(body.over);
  const { bucket } = body;
  if (!Number.isInteger(innings) || innings < 1 || !Number.isInteger(over) || over < 0) {
    throw new HttpError(400, 'innings must be an integer >= 1 and over an integer >= 0 (0-based, as in ball.over)');
  }
  if (!BUCKETS.includes(bucket)) throw new HttpError(400, `bucket must be one of ${BUCKETS.join(', ')}`);
  const match = store.getMatch(matchId);
  if (over >= match.overs) throw new HttpError(400, `over must be below ${match.overs}`);
  const last = store.lastBall(matchId);
  const win = last ? store.predictionWindow(last, match.overs) : { innings: 1, over: 0, open: true };
  if (innings < win.innings || store.overStarted(matchId, innings, over)) {
    throw new HttpError(409, 'Predictions for that over are locked: it has already started');
  }
  if (innings > win.innings) throw new HttpError(409, `That innings has not started yet; predictions are open for innings ${win.innings}`);
  try {
    q.insert.run(matchId, userId, innings, over, bucket, Date.now());
  } catch (e) {
    if (db.isUniqueViolation(e)) throw new HttpError(409, 'You already predicted this over');
    throw e;
  }
  return { innings, over, bucket, points: null };
});

/** Score an over once it is complete (or the innings ended mid-over). Idempotent. */
function scoreOver(matchId, innings, over) {
  const runs = q.overRuns.get(matchId, innings, over).r;
  const bucket = bucketFor(runs);
  const fresh = q.overResult.run(matchId, innings, over, runs, bucket, Date.now()).changes > 0;
  if (!fresh) return null;
  const preds = q.forOver.all(matchId, innings, over);
  db.transaction(() => preds.forEach((p) => q.setPoints.run(pointsFor(p.bucket, bucket), p.id)))();
  return { innings, over, runs, bucket, scored: preds.length };
}

const leaderboard = (matchId, limit = 50) => q.leaderboard.all(matchId, limit);
const mine = (matchId, userId) => q.mine.all(matchId, userId);
const recentResults = (matchId) => q.recentResults.all(matchId);

module.exports = { create, scoreOver, leaderboard, mine, recentResults, HttpError };
