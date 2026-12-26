'use strict';
const db = require('./db');
const bus = require('./bus');
const config = require('./config');
const { moderate } = require('./ai/moderation');

const q = {
  insert: db.prepare('INSERT INTO chat (match_id,user_id,name,text,created_at) VALUES (?,?,?,?,?)'),
  recent: db.prepare('SELECT id, user_id AS userId, name, text, created_at AS ts FROM chat WHERE match_id = ? AND id < ? ORDER BY id DESC LIMIT ?'),
};

// Sliding-window rate limit: 5 messages per 10 s per user. Uses Redis when scaled out, memory otherwise.
const local = new Map();
async function allow(key) {
  const now = Date.now();
  const redis = bus.getRedis();
  if (redis) {
    const k = `krik:rl:${key}`;
    const res = await redis.multi()
      .zremrangebyscore(k, 0, now - config.chatWindowMs)
      .zadd(k, now, `${now}-${Math.random()}`)
      .zcard(k)
      .zrange(k, 0, 0, 'WITHSCORES')
      .pexpire(k, config.chatWindowMs)
      .exec();
    const count = res[2][1];
    const oldest = Number(res[3][1][1] || now);
    return { ok: count <= config.chatLimit, retryAfterMs: Math.max(0, oldest + config.chatWindowMs - now) };
  }
  const arr = (local.get(key) || []).filter((t) => t > now - config.chatWindowMs);
  arr.push(now);
  local.set(key, arr);
  return { ok: arr.length <= config.chatLimit, retryAfterMs: Math.max(0, arr[0] + config.chatWindowMs - now) };
}
setInterval(() => {
  const cutoff = Date.now() - config.chatWindowMs;
  for (const [k, arr] of local) if (!arr.some((t) => t > cutoff)) local.delete(k);
}, 30000).unref();

async function post(matchId, user, rawText) {
  const text = String(rawText ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return { status: 400, body: { error: 'Message text is required' } };
  if (text.length > 280) return { status: 400, body: { error: 'Messages are limited to 280 characters' } };

  const rl = await allow(`${user.id}`); // every attempt counts, including blocked ones
  if (!rl.ok) {
    const retryAfter = Math.ceil(rl.retryAfterMs / 1000);
    return { status: 429, headers: { 'Retry-After': String(retryAfter) }, body: { error: `Slow down: max ${config.chatLimit} messages per ${config.chatWindowMs / 1000} seconds`, retryAfter } };
  }
  const verdict = await moderate(text);
  if (verdict.blocked) return { status: 422, body: { error: 'Message blocked by moderation', reason: verdict.reason } };

  const ts = Date.now();
  const info = q.insert.run(matchId, user.id, user.name, text, ts);
  const message = { id: Number(info.lastInsertRowid), userId: user.id, name: user.name, text, ts };
  bus.publish(matchId, { type: 'chat', message });
  return { status: 201, body: { message } };
}

const history = (matchId, before = Number.MAX_SAFE_INTEGER, limit = 50) => q.recent.all(matchId, before, Math.min(limit, 100)).reverse();

module.exports = { post, history };
