'use strict';
// Bonus: Web Push notifications for wickets (VAPID). Keys are generated once and kept in the database.
const webpush = require('web-push');
const db = require('./db');
const config = require('./config');

let keys;
function vapid() {
  if (keys) return keys;
  const row = db.prepare("SELECT v FROM kv WHERE k = 'vapid'").get();
  if (row) keys = JSON.parse(row.v);
  else {
    keys = webpush.generateVAPIDKeys();
    db.prepare("INSERT OR IGNORE INTO kv (k, v) VALUES ('vapid', ?)").run(JSON.stringify(keys));
    keys = JSON.parse(db.prepare("SELECT v FROM kv WHERE k = 'vapid'").get().v);
  }
  webpush.setVapidDetails(config.vapidSubject, keys.publicKey, keys.privateKey);
  return keys;
}

function subscribe(matchId, userId, sub) {
  if (!sub || typeof sub.endpoint !== 'string' || !/^https:\/\//.test(sub.endpoint) || !sub.keys) throw new Error('invalid subscription');
  db.prepare('INSERT OR REPLACE INTO push_subscriptions (endpoint,user_id,match_id,data,created_at) VALUES (?,?,?,?,?)')
    .run(sub.endpoint, userId || null, matchId, JSON.stringify(sub), Date.now());
}
function unsubscribe(endpoint) {
  db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?').run(endpoint);
}

async function notifyWicket(matchId, ball) {
  const subs = db.prepare('SELECT endpoint, data FROM push_subscriptions WHERE match_id = ?').all(matchId);
  if (!subs.length) return;
  vapid();
  const payload = JSON.stringify({
    title: `WICKET! ${ball.battingTeam} ${ball.score.runs}/${ball.score.wickets}`,
    body: `${ball.playerOut} ${ball.wicketKind === 'run out' ? 'run out' : `out, ${ball.wicketKind}`} (${ball.score.overs} ov)`,
    url: `/?match=${matchId}`, tag: `wicket-${matchId}`,
  });
  await Promise.all(subs.map(async (s) => {
    try { await webpush.sendNotification(JSON.parse(s.data), payload, { TTL: 60 }); } catch (e) {
      if (e.statusCode === 404 || e.statusCode === 410) unsubscribe(s.endpoint);
    }
  }));
}

module.exports = { vapid, subscribe, unsubscribe, notifyWicket };
