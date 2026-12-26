'use strict';
// Event bus: in-process by default, Redis pub/sub when REDIS_URL is set (G1: scale the hub across instances).
const { EventEmitter } = require('events');
const config = require('./config');

const CHANNEL = 'krik:events';
const emitter = new EventEmitter();
emitter.setMaxListeners(0);
let pub = null;
let sub = null;
let redis = null; // general-purpose client (rate limits, leader lock)

async function init() {
  if (!config.redisUrl) return;
  const Redis = require('ioredis');
  pub = new Redis(config.redisUrl, { maxRetriesPerRequest: 2 });
  sub = new Redis(config.redisUrl, { maxRetriesPerRequest: 2 });
  redis = pub;
  await sub.subscribe(CHANNEL);
  sub.on('message', (_ch, raw) => {
    try {
      const { matchId, msg } = JSON.parse(raw);
      emitter.emit('event', matchId, msg);
    } catch { /* ignore malformed */ }
  });
  console.log(`[bus] redis pub/sub on ${CHANNEL}`);
}

/** Publish to every instance (including this one). */
function publish(matchId, msg) {
  if (pub) pub.publish(CHANNEL, JSON.stringify({ matchId, msg })).catch((e) => console.error('[bus] publish', e.message));
  else setImmediate(() => emitter.emit('event', matchId, msg));
}

const onEvent = (fn) => emitter.on('event', fn);
const getRedis = () => redis;

async function close() {
  if (sub) await sub.quit().catch(() => {});
  if (pub) await pub.quit().catch(() => {});
}

module.exports = { init, publish, onEvent, getRedis, close };
