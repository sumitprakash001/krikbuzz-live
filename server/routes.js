'use strict';
const express = require('express');
const auth = require('./auth');
const store = require('./store');
const predictions = require('./predictions');
const chat = require('./chat');
const simulator = require('./simulator');
const push = require('./push');
const hub = require('./hub');
const llm = require('./ai/llm');
const { ask } = require('./ai/ask');
const config = require('./config');

const r = express.Router();
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

r.get('/health', (req, res) => res.json({ status: 'ok' }));
r.get('/info', (req, res) => res.json({
  instance: config.instanceId, llm: llm.info, redis: !!config.redisUrl, ws: hub.stats(), simulator: simulator.status('demo'),
}));

// ---- Auth (M1) ----
r.post('/auth/signup', (req, res) => res.status(201).json(auth.signup(req.body)));
r.post('/auth/login', (req, res) => res.json(auth.login(req.body)));
r.get('/auth/me', auth.authenticate(), (req, res) => res.json({ user: req.user }));

// ---- Matches & balls (M2) ----
const loadMatch = (req, res, next) => {
  req.match = store.getMatch(req.params.id);
  if (!req.match) return res.status(404).json({ error: 'Match not found' });
  next();
};

r.get('/matches', (req, res) => {
  const matches = store.listMatches().map((m) => {
    const s = store.matchState(m.id);
    const c = s.current;
    return {
      id: m.id, title: m.title, teamA: m.team_a, teamB: m.team_b, venue: m.venue, overs: m.overs, status: s.status, lastSeq: s.lastSeq, game: s.game,
      score: c ? { battingTeam: c.battingTeam, runs: c.runs, wickets: c.wickets, overs: c.overs, runRate: c.runRate, target: c.target } : null,
    };
  });
  res.json({ matches });
});

r.get('/matches/:id', loadMatch, (req, res) => res.json(store.matchState(req.params.id)));

r.get('/matches/:id/balls', loadMatch, (req, res) => {
  const since = /^\d+$/.test(req.query.since || '') ? Number(req.query.since) : 0;
  const limit = /^\d+$/.test(req.query.limit || '') ? Math.min(Number(req.query.limit), 10000) : undefined;
  res.json({ balls: store.ballsSince(req.params.id, since, limit) });
});

r.get('/matches/:id/summaries', loadMatch, (req, res) => res.json({ summaries: store.summaries(req.params.id) }));

// ---- Predictions (M4) ----
r.post('/matches/:id/predictions', auth.authenticate(), loadMatch, (req, res) => {
  const p = predictions.create(req.params.id, req.user.id, req.body || {});
  res.status(201).json({ prediction: p });
});
r.get('/matches/:id/predictions/me', auth.authenticate(), loadMatch, (req, res) => {
  res.json({ predictions: predictions.mine(req.params.id, req.user.id), window: store.matchState(req.params.id).prediction });
});
r.get('/matches/:id/leaderboard', loadMatch, (req, res) => {
  res.json({ leaderboard: predictions.leaderboard(req.params.id), recentOvers: predictions.recentResults(req.params.id) });
});

// ---- Chat (M5) ----
r.get('/matches/:id/chat', loadMatch, (req, res) => {
  const before = /^\d+$/.test(req.query.before || '') ? Number(req.query.before) : undefined;
  res.json({ messages: chat.history(req.params.id, before) });
});
r.post('/matches/:id/chat', auth.authenticate(), loadMatch, wrap(async (req, res) => {
  const out = await chat.post(req.params.id, req.user, req.body?.text);
  if (out.headers) res.set(out.headers);
  res.status(out.status).json(out.body);
}));

// ---- Ask the match (M6b) ----
r.post('/matches/:id/ask', auth.authenticate(false), loadMatch, wrap(async (req, res) => {
  const question = String(req.body?.question || '').trim();
  if (!question) return res.status(400).json({ error: 'question is required' });
  if (question.length > 300) return res.status(400).json({ error: 'question is too long (max 300 characters)' });
  res.json(await ask(req.params.id, question));
}));

// ---- Admin ----
r.post('/matches/:id/simulate', auth.authenticate(), auth.requireRole('admin'), loadMatch, (req, res) => {
  const out = simulator.control(req.params.id, req.body || {});
  res.json({ ok: true, ...out, status: simulator.status(req.params.id) });
});

// ---- Push (bonus) ----
r.get('/push/vapid-key', (req, res) => res.json({ publicKey: push.vapid().publicKey }));
r.post('/matches/:id/push/subscribe', auth.authenticate(false), loadMatch, (req, res) => {
  push.subscribe(req.params.id, req.user?.id, req.body?.subscription);
  res.status(201).json({ ok: true });
});
r.post('/push/unsubscribe', (req, res) => { push.unsubscribe(String(req.body?.endpoint || '')); res.json({ ok: true }); });

r.use((req, res) => res.status(404).json({ error: 'Not found' }));
// eslint-disable-next-line no-unused-vars
r.use((err, req, res, next) => {
  const status = err.status || (err.type === 'entity.parse.failed' ? 400 : 500);
  if (status >= 500) console.error(err);
  res.status(status).json({ error: status >= 500 ? 'Internal server error' : err.message });
});

module.exports = r;
