'use strict';
// What happens when a ball lands. Store + fan-out first (the hot path), then everything slow runs async.
const db = require('./db');
const store = require('./store');
const bus = require('./bus');
const predictions = require('./predictions');
const { commentaryFor } = require('./ai/commentary');
const { inningsSummary } = require('./ai/summary');
const push = require('./push');

function ingestBall(matchId, ball) {
  const saved = store.insertBall(matchId, ball);
  bus.publish(matchId, saved); // { type: 'ball', seq, ... }

  // Predictions: score the over when it completes, or when the innings ends mid-over.
  if (saved.overComplete || saved.inningsEnd) {
    const res = predictions.scoreOver(matchId, saved.innings, saved.over);
    if (res) bus.publish(matchId, { type: 'over_scored', ...res });
    bus.publish(matchId, { type: 'leaderboard', leaderboard: predictions.leaderboard(matchId, 20) });
  }
  bus.publish(matchId, { type: 'prediction_window', ...store.predictionWindow(saved, store.getMatch(matchId).overs) });

  // Commentary never blocks the feed.
  commentaryFor(saved)
    .then((text) => {
      store.setCommentary(matchId, saved.seq, text);
      bus.publish(matchId, { type: 'commentary', seq: saved.seq, text });
    })
    .catch((e) => console.error('[commentary]', e.message));

  if (saved.wicket) push.notifyWicket(matchId, saved).catch(() => {});

  if (saved.inningsEnd) {
    const card = store.matchState(matchId).innings.find((c) => c.innings === saved.innings);
    inningsSummary(card)
      .then((summary) => {
        db.prepare('INSERT OR REPLACE INTO innings_summaries (match_id,innings,data,created_at) VALUES (?,?,?,?)')
          .run(matchId, saved.innings, JSON.stringify(summary), Date.now());
        bus.publish(matchId, { type: 'innings_summary', ...summary });
      })
      .catch((e) => console.error('[summary]', e.message));
  }
  return saved;
}

module.exports = { ingestBall };
