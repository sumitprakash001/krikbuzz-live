'use strict';
// G1 check: two instances behind Redis. A fan on each instance must see the same balls and chat.
// Usage: node scripts/scale-test.js http://localhost:8081 http://localhost:8082
const WebSocket = require('ws');

const [A, B] = process.argv.slice(2);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const post = async (base, p, body, token) => (await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) })).json();

function listen(base) {
  const ws = new WebSocket(`${base.replace('http', 'ws')}/ws?matchId=demo`);
  const msgs = [];
  ws.on('message', (d) => { const m = JSON.parse(d); m._rx = Date.now(); msgs.push(m); });
  return { ws, msgs, open: new Promise((r) => ws.on('open', r)) };
}

(async () => {
  const infoA = await (await fetch(`${A}/api/info`)).json();
  const infoB = await (await fetch(`${B}/api/info`)).json();
  console.log(`A=${infoA.instance} leader=${infoA.simulator.leader} | B=${infoB.instance} leader=${infoB.simulator.leader}`);
  const a = listen(A); const b = listen(B);
  await Promise.all([a.open, b.open]);
  const email = `scale${Date.now()}@x.com`;
  const { token } = await post(A, '/api/auth/signup', { email, password: 'secret1', name: 'Scaler' });
  await sleep(3000);
  const chat = await post(B, '/api/matches/demo/chat', { text: 'hello from instance B' }, token);
  await sleep(500);
  const ballsA = a.msgs.filter((m) => m.type === 'ball').map((m) => m.seq);
  const ballsB = b.msgs.filter((m) => m.type === 'ball').map((m) => m.seq);
  const common = ballsA.filter((s) => ballsB.includes(s));
  const lat = b.msgs.filter((m) => m.type === 'ball').map((m) => m._rx - m.ts);
  const chatOnA = a.msgs.some((m) => m.type === 'chat' && m.message.text === 'hello from instance B');
  console.log(`balls on A: ${ballsA.join(',')}`);
  console.log(`balls on B: ${ballsB.join(',')}`);
  console.log(`same balls on both: ${common.length === ballsA.length && ballsA.length === ballsB.length}, max latency on B: ${Math.max(...lat)}ms`);
  console.log(`chat posted on B (status ok: ${!!chat.message}) delivered to fan on A: ${chatOnA}`);
  // Rate limit is shared via Redis: alternate instances.
  const codes = [];
  for (let i = 0; i < 6; i += 1) {
    const res = await fetch(`${i % 2 ? A : B}/api/matches/demo/chat`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ text: `x${i}` }) });
    codes.push(res.status);
  }
  console.log(`shared rate limit across instances: ${codes.join(',')}`);
  a.ws.close(); b.ws.close();
  const pass = common.length > 0 && common.length === ballsA.length && ballsA.length === ballsB.length && chatOnA && codes.includes(429);
  console.log(pass ? 'PASS' : 'FAIL');
  process.exit(pass ? 0 : 1);
})();
