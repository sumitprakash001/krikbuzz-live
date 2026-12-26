'use strict';
const http = require('http');
const path = require('path');
const express = require('express');
const config = require('./config');
const bus = require('./bus');
const store = require('./store');
const auth = require('./auth');
const hub = require('./hub');
const simulator = require('./simulator');
const llm = require('./ai/llm');

async function main() {
  await bus.init();
  auth.seedAdmin();
  store.ensureMatch({
    id: 'demo', title: 'Krikbuzz Demo T20', teamA: 'Mumbai Monsoons', teamB: 'Chennai Cyclones',
    venue: 'Simulated Stadium', overs: config.oversPerInnings,
  });

  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '16kb' }));
  app.use((req, res, next) => { res.set('X-Instance', config.instanceId); next(); });
  // Permissive CORS so a separately hosted client or a test harness can call the API.
  app.use('/api', (req, res, next) => {
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    res.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });
  app.use('/api', require('./routes'));
  app.use(express.static(path.join(__dirname, '..', 'public'), {
    setHeaders: (res, p) => { if (p.endsWith('sw.js') || p.endsWith('.html')) res.set('Cache-Control', 'no-cache'); },
  }));

  const server = http.createServer(app);
  hub.attach(server);
  server.listen(config.port, () => {
    console.log(`[krikbuzz] ${config.instanceId} on :${config.port}  llm=${llm.info.provider}  redis=${config.redisUrl ? 'on' : 'off'}`);
    simulator.startAuto();
  });

  const shutdown = () => { server.close(); simulator.release().finally(() => bus.close()).finally(() => process.exit(0)); };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((e) => { console.error(e); process.exit(1); });
