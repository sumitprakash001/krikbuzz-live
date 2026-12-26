'use strict';

const { WebSocketServer } = require('ws');
const store = require('./store');
const bus = require('./bus');

const rooms = new Map(); // matchId -> Set<conn>
let wss;

function send(conn, msg) {
  if (conn.ws.readyState !== 1) return;
  conn.ws.send(typeof msg === 'string' ? msg : JSON.stringify(msg));
}

function sendBall(conn, ball) {
  if (ball.seq <= conn.lastSeq) return; // already delivered
  if (ball.seq > conn.lastSeq + 1) {
    
    for (const b of store.ballsBetween(conn.matchId, conn.lastSeq, ball.seq)) { send(conn, b); conn.lastSeq = b.seq; }
  }
  send(conn, ball);
  conn.lastSeq = ball.seq;
}

function attach(server) {
  wss = new WebSocketServer({ noServer: true, maxPayload: 4096 });
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname !== '/ws') { socket.destroy(); return; }
    const matchId = url.searchParams.get('matchId') || 'demo';
    if (!store.getMatch(matchId)) {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n'); socket.destroy(); return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => onConnection(ws, matchId, url.searchParams.get('since')));
  });

  const ping = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.isAlive === false) { ws.terminate(); continue; }
      ws.isAlive = false;
      ws.ping();
    }
  }, 25000);
  ping.unref();

  bus.onEvent((matchId, msg) => {
    const room = rooms.get(matchId);
    if (!room) return;
    const raw = msg.type === 'ball' ? null : JSON.stringify(msg);
    for (const conn of room) {
      if (msg.type === 'ball') sendBall(conn, msg);
      else send(conn, raw);
    }
  });
}

function onConnection(ws, matchId, sinceRaw) {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  const state = store.matchState(matchId);
  const since = sinceRaw != null && /^\d+$/.test(sinceRaw) ? Number(sinceRaw) : null;
  const conn = { ws, matchId, lastSeq: since ?? state.lastSeq };

  send(conn, { type: 'snapshot', state, replayFrom: conn.lastSeq });
  if (since != null) {
    const missed = store.ballsSince(matchId, since);
    for (const b of missed) { send(conn, b); conn.lastSeq = b.seq; }
    send(conn, { type: 'replay_done', count: missed.length, lastSeq: conn.lastSeq });
  }
  if (!rooms.has(matchId)) rooms.set(matchId, new Set());
  rooms.get(matchId).add(conn);
  broadcastPresence(matchId);

  ws.on('message', (data) => {
    try { if (JSON.parse(data).type === 'ping') send(conn, { type: 'pong', t: Date.now() }); } catch { /* ignore */ }
  });
  ws.on('close', () => {
    rooms.get(matchId)?.delete(conn);
    broadcastPresence(matchId);
  });
}

const presenceTimers = new Map();
function broadcastPresence(matchId) {
  if (presenceTimers.has(matchId)) return;
  presenceTimers.set(matchId, setTimeout(() => {
    presenceTimers.delete(matchId);
    const room = rooms.get(matchId);
    if (!room) return;
    const msg = JSON.stringify({ type: 'presence', watching: room.size });
    for (const conn of room) send(conn, msg);
  }, 1000));
}

const stats = () => ({ connections: wss ? wss.clients.size : 0, rooms: [...rooms].map(([id, s]) => ({ matchId: id, sockets: s.size })) });

module.exports = { attach, stats };
