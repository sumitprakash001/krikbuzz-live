'use strict';
const crypto = require('crypto');

const env = process.env;
const num = (v, d) => (v === undefined || v === '' || isNaN(Number(v)) ? d : Number(v));

module.exports = {
  port: num(env.PORT, 8080),
  instanceId: env.INSTANCE_ID || `node-${crypto.randomBytes(3).toString('hex')}`,
  dbPath: env.DB_PATH || './data/krikbuzz.db',
  jwtSecret: env.JWT_SECRET || '', // empty: a random secret is generated once and kept in the database
  jwtTtl: env.JWT_TTL || '7d',
  adminEmail: (env.ADMIN_EMAIL || 'admin@krikbuzz.local').toLowerCase(),
  adminPassword: env.ADMIN_PASSWORD || 'admin12345',
  demoFanEmail: (env.DEMO_FAN_EMAIL || 'fan@krikbuzz.local').toLowerCase(),
  demoFanPassword: env.DEMO_FAN_PASSWORD || 'fan12345',
  adminEmails: (env.ADMIN_EMAILS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
  redisUrl: env.REDIS_URL || '',
  // Simulator
  simulator: env.SIMULATOR !== 'off',
  ballIntervalMs: num(env.BALL_INTERVAL_MS, 2500),
  oversPerInnings: num(env.OVERS_PER_INNINGS, 20),
  // Chat
  chatLimit: num(env.CHAT_LIMIT, 5),
  chatWindowMs: num(env.CHAT_WINDOW_MS, 10000),
  // LLM
  llm: {
    provider: (env.LLM_PROVIDER || '').toLowerCase(), // gemini | groq | openrouter | openai
    apiKey: env.LLM_API_KEY || env.GEMINI_API_KEY || env.GROQ_API_KEY || env.OPENROUTER_API_KEY || '',
    model: env.LLM_MODEL || '',
    baseUrl: env.LLM_BASE_URL || '',
    timeoutMs: num(env.LLM_TIMEOUT_MS, 4000),
  },
  vapidSubject: env.VAPID_SUBJECT || 'mailto:admin@krikbuzz.local',
};

// Infer the provider from whichever key was supplied.
const llm = module.exports.llm;
if (!llm.provider) {
  if (env.GEMINI_API_KEY) llm.provider = 'gemini';
  else if (env.GROQ_API_KEY) llm.provider = 'groq';
  else if (env.OPENROUTER_API_KEY) llm.provider = 'openrouter';
  else if (env.LLM_API_KEY && env.LLM_BASE_URL) llm.provider = 'openai';
}
