'use strict';
// End-to-end tests against a real server process: node --test test/
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const WebSocket = require('ws');

const PORT = 18000 + Math.floor(Math.random() * 1000);
const BASE = `http://localhost:${PORT}`;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-'));
let proc;

const call = async (method, p, body, token) => {
  const res = await fetch(BASE + p, {
    method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json().catch(() => null), headers: res.headers };
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function wsCollect(since) {
  const ws = new WebSocket(`ws://localhost:${PORT}/ws?matchId=demo${since != null ? `&since=${since}` : ''}`);
  const msgs = [];
  ws.on('message', (d) => { const m = JSON.parse(d); m._rx = Date.now(); msgs.push(m); });
  const opened = new Promise((r) => ws.on('open', r));
  return { ws, msgs, opened, balls: () => msgs.filter((m) => m.type === 'ball') };
}

let admin; let fan; let fan2;

before(async () => {
  proc = spawn(process.execPath, ['server/index.js'], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, PORT: String(PORT), DB_PATH: path.join(dir, 'test.db'), BALL_INTERVAL_MS: '400', JWT_SECRET: 'test', REDIS_URL: '',
      GEMINI_API_KEY: '', GROQ_API_KEY: '', OPENROUTER_API_KEY: '', LLM_API_KEY: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stderr.on('data', (d) => process.stderr.write(d));
  for (let i = 0; i < 50; i += 1) {
    try { if ((await call('GET', '/api/health')).status === 200) break; } catch { /* not up yet */ }
    await sleep(100);
  }
  admin = (await call('POST', '/api/auth/login', { email: 'admin@krikbuzz.local', password: 'admin12345' })).body;
  fan = (await call('POST', '/api/auth/signup', { email: 'fan@x.com', password: 'secret1', name: 'Fan One' })).body;
  fan2 = (await call('POST', '/api/auth/signup', { email: 'fan2@x.com', password: 'secret2', name: 'Fan Two' })).body;
  await sleep(2500); // let some balls land
});
after(async () => {
  proc.kill();
  await new Promise((r) => proc.once('exit', r));
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* Windows can hold the file a moment longer */ }
});
test('health', async () => {
  const r = await call('GET', '/api/health');
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { status: 'ok' });
});

test('M1 auth: signup, login, errors, roles', async () => {
  assert.ok(fan.token && fan.user.role === 'fan');
  assert.equal(admin.user.role, 'admin');
  assert.equal((await call('POST', '/api/auth/signup', { email: 'fan@x.com', password: 'secret1', name: 'Dup' })).status, 409);
  assert.equal((await call('POST', '/api/auth/signup', { email: 'bad', password: 'x', name: '' })).status, 400);
  assert.equal((await call('POST', '/api/auth/login', { email: 'fan@x.com', password: 'nope' })).status, 401);
  const ok = await call('POST', '/api/auth/login', { email: 'FAN@x.com', password: 'secret1' });
  assert.equal(ok.status, 200);
  assert.ok(ok.body.token);
  // role cannot be self-assigned
  const sneaky = await call('POST', '/api/auth/signup', { email: 'sneaky@x.com', password: 'secret1', name: 'S', role: 'admin' });
  assert.equal(sneaky.body.user.role, 'fan');
  assert.equal((await call('POST', '/api/matches/demo/simulate', { action: 'step' })).status, 401);
  assert.equal((await call('POST', '/api/matches/demo/simulate', { action: 'step' }, fan.token)).status, 403);
  assert.equal((await call('POST', '/api/matches/demo/simulate', { action: 'step' }, 'garbage')).status, 401);
  const s = await call('POST', '/api/matches/demo/simulate', { action: 'step', count: 2 }, admin.token);
  assert.equal(s.status, 200);
  assert.equal(s.body.balls.length, 2);
});

test('M2 matches and balls?since', async () => {
  const m = await call('GET', '/api/matches');
  assert.ok(m.body.matches.find((x) => x.id === 'demo'));
  const all = (await call('GET', '/api/matches/demo/balls?since=0')).body.balls;
  assert.ok(all.length >= 3);
  all.forEach((b, i) => { assert.equal(b.type, 'ball'); assert.equal(b.seq, i + 1); });
  const since = (await call('GET', '/api/matches/demo/balls?since=2')).body.balls;
  assert.ok(since.every((b) => b.seq > 2));
  assert.equal(since[0].seq, 3);
  // overs count legal balls only
  const last = all[all.length - 1];
  const legal = all.filter((b) => b.innings === last.innings && b.legal).length;
  assert.equal(last.score.legalBalls, legal);
  assert.equal(last.score.overs, `${Math.floor(legal / 6)}.${legal % 6}`);
  const runs = all.filter((b) => b.innings === last.innings).reduce((s, b) => s + b.runs, 0);
  assert.equal(last.score.runs, runs);
  assert.equal((await call('GET', '/api/matches/nope/balls')).status, 404);
});

test('M3 realtime: fan-out under 1s to many clients, replay on reconnect in order', async () => {
  const clients = Array.from({ length: 5 }, () => wsCollect());
  await Promise.all(clients.map((c) => c.opened));
  await sleep(1800);
  for (const c of clients) {
    const balls = c.balls();
    assert.ok(balls.length >= 2, 'received live balls');
    for (const b of balls) assert.ok(b._rx - b.ts < 1000, `latency ${b._rx - b.ts}ms`);
    for (let i = 1; i < balls.length; i += 1) assert.equal(balls[i].seq, balls[i - 1].seq + 1);
  }
  // Disconnect one, miss some balls, reconnect with since=lastSeq.
  const first = clients[0];
  const lastSeq = first.balls().at(-1).seq;
  clients.forEach((c) => c.ws.close());
  await sleep(1500);
  const re = wsCollect(lastSeq);
  await re.opened;
  await sleep(1200);
  const got = re.balls();
  assert.ok(got.length >= 3);
  assert.equal(got[0].seq, lastSeq + 1, 'first replayed ball follows the last seen one');
  for (let i = 1; i < got.length; i += 1) assert.equal(got[i].seq, got[i - 1].seq + 1, 'no gaps or duplicates');
  const doneIdx = re.msgs.findIndex((m) => m.type === 'replay_done');
  assert.ok(doneIdx > 0);
  assert.ok(re.msgs.filter((m) => m.type === 'commentary').length > 0, 'commentary follows balls');
  re.ws.close();
});

test('M4 predictions: lock, one per over, scoring, leaderboard', async () => {
  // Pause the simulator so the test controls the overs.
  await call('POST', '/api/matches/demo/simulate', { action: 'stop' }, admin.token);
  let st = (await call('GET', '/api/matches/demo')).body;
  // Finish the current over so we start clean.
  while (st.current && !st.current.complete && st.current.legalBalls % 6 !== 0) {
    await call('POST', '/api/matches/demo/simulate', { action: 'step' }, admin.token);
    st = (await call('GET', '/api/matches/demo')).body;
  }
  const w = st.prediction;
  assert.ok(w.open);
  assert.equal((await call('POST', '/api/matches/demo/predictions', { innings: w.innings, over: w.over, bucket: '7-9' }, fan.token)).status, 400);
  assert.equal((await call('POST', '/api/matches/demo/predictions', { innings: w.innings, over: w.over, bucket: '6-10' })).status, 401);
  const p1 = await call('POST', '/api/matches/demo/predictions', { innings: w.innings, over: w.over, bucket: '6-10' }, fan.token);
  assert.equal(p1.status, 201);
  assert.equal((await call('POST', '/api/matches/demo/predictions', { innings: w.innings, over: w.over, bucket: '11+' }, fan.token)).status, 409);
  assert.equal((await call('POST', '/api/matches/demo/predictions', { innings: w.innings, over: w.over, bucket: '0-5' }, fan2.token)).status, 201);

  // First ball of the over -> locked.
  await call('POST', '/api/matches/demo/simulate', { action: 'step' }, admin.token);
  const late = await call('POST', '/api/matches/demo/predictions', { innings: w.innings, over: w.over, bucket: '11+' }, admin.token);
  assert.equal(late.status, 409);

  // Bowl until that over is complete.
  let balls;
  for (let i = 0; i < 20; i += 1) {
    const r = await call('POST', '/api/matches/demo/simulate', { action: 'step' }, admin.token);
    const b = r.body.balls[0];
    if (b.innings !== w.innings || b.over !== w.over || b.ball === 6) break;
  }
  balls = (await call('GET', '/api/matches/demo/balls?since=0')).body.balls.filter((b) => b.innings === w.innings && b.over === w.over);
  const runs = balls.reduce((s, b) => s + b.runs, 0);
  const actual = runs <= 5 ? '0-5' : runs <= 10 ? '6-10' : '11+';
  const pts = (pred) => (pred === actual ? 10 : Math.abs(['0-5', '6-10', '11+'].indexOf(pred) - ['0-5', '6-10', '11+'].indexOf(actual)) === 1 ? 3 : 0);
  const mine = (await call('GET', '/api/matches/demo/predictions/me', null, fan.token)).body.predictions;
  assert.equal(mine.find((p) => p.innings === w.innings && p.over === w.over).points, pts('6-10'));
  const lb = (await call('GET', '/api/matches/demo/leaderboard')).body.leaderboard;
  assert.equal(lb.find((r) => r.name === 'Fan One').points, pts('6-10'));
  assert.equal(lb.find((r) => r.name === 'Fan Two').points, pts('0-5'));
  await call('POST', '/api/matches/demo/simulate', { action: 'start', intervalMs: 400 }, admin.token);
});

test('M5 chat: post, moderation 422, rate limit 429', async () => {
  const ok = await call('POST', '/api/matches/demo/chat', { text: 'What a shot that was!' }, fan2.token);
  assert.equal(ok.status, 201);
  assert.equal(ok.body.message.name, 'Fan Two');
  const bad = await call('POST', '/api/matches/demo/chat', { text: 'you are a f*ck1ng idiot' }, fan.token);
  assert.equal(bad.status, 422);
  const bad2 = await call('POST', '/api/matches/demo/chat', { text: 'chutiya umpire' }, fan.token);
  assert.equal(bad2.status, 422);
  const bad3 = await call('POST', '/api/matches/demo/chat', { text: 'tu bsdk hai' }, fan.token);
  assert.equal(bad3.status, 422);
  assert.equal((await call('POST', '/api/matches/demo/chat', { text: 'hi' })).status, 401);
  // fan2 has 1 message in the window; 4 more allowed, then 429.
  const codes = [];
  for (let i = 0; i < 5; i += 1) codes.push((await call('POST', '/api/matches/demo/chat', { text: `msg ${i}` }, fan2.token)).status);
  assert.deepEqual(codes, [201, 201, 201, 201, 429]);
  const hist = (await call('GET', '/api/matches/demo/chat')).body.messages;
  assert.ok(hist.some((m) => m.text === 'What a shot that was!'));
  assert.ok(!hist.some((m) => /idiot|chutiya/.test(m.text)));
});

test('M6 ask the match: grounded answers and refusals', async () => {
  const st = (await call('GET', '/api/matches/demo')).body;
  const top = await call('POST', '/api/matches/demo/ask', { question: 'who is the top scorer?' });
  assert.equal(top.status, 200);
  const best = st.innings.flatMap((c) => c.batting).sort((a, b) => b.runs - a.runs)[0];
  assert.match(top.body.answer, new RegExp(String(best.runs)));
  const refuse = await call('POST', '/api/matches/demo/ask', { question: "What's the weather in Mumbai tomorrow?" });
  assert.equal(refuse.body.source, 'refusal');
  assert.doesNotMatch(refuse.body.answer, /\d/);
  const who = await call('POST', '/api/matches/demo/ask', { question: 'who will win?' });
  assert.equal(who.body.source, 'refusal');
  assert.equal((await call('POST', '/api/matches/demo/ask', { question: '' })).status, 400);
  // Commentary exists on stored balls.
  const balls = (await call('GET', '/api/matches/demo/balls?since=0')).body.balls;
  assert.ok(balls.slice(0, -2).every((b) => typeof b.commentary === 'string' && b.commentary.length > 0));
});
