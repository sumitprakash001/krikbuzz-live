'use strict';
const fs = require('fs');
const path = require('path');
const config = require('./config');

// Node's built-in SQLite (node:sqlite, Node >= 22.13): nothing to compile on install, on any OS.
// Hide its one-time "experimental" notice so the logs stay clean.
const emitWarning = process.emitWarning;
process.emitWarning = (w, ...rest) => {
  if (String(w && w.message ? w.message : w).includes('SQLite')) return;
  emitWarning.call(process, w, ...rest);
};
let DatabaseSync;
try {
  ({ DatabaseSync } = require('node:sqlite'));
} catch {
  console.error('Krikbuzz needs Node.js 22.13 or newer (it uses the built-in node:sqlite). You have ' + process.version);
  process.exit(1);
}

fs.mkdirSync(path.dirname(path.resolve(config.dbPath)), { recursive: true });
const db = new DatabaseSync(config.dbPath, { timeout: 5000 });
// busy_timeout first: several instances may open the same file at the same moment.
db.exec('PRAGMA busy_timeout = 5000;');
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');

// better-sqlite3-style transaction helper: db.transaction(fn) returns a function that runs fn atomically.
// IMMEDIATE takes the write lock up front, so two instances sharing the file never interleave writes.
let depth = 0;
db.transaction = (fn) => (...args) => {
  const sp = `sp${depth}`;
  db.exec(depth === 0 ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${sp}`);
  depth += 1;
  try {
    const out = fn(...args);
    depth -= 1;
    db.exec(depth === 0 ? 'COMMIT' : `RELEASE ${sp}`);
    return out;
  } catch (e) {
    depth -= 1;
    db.exec(depth === 0 ? 'ROLLBACK' : `ROLLBACK TO ${sp}; RELEASE ${sp}`);
    throw e;
  }
};
db.isUniqueViolation = (e) => /UNIQUE constraint failed/i.test(String(e && e.message));

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'fan' CHECK (role IN ('fan','admin')),
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS matches (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  team_a TEXT NOT NULL,
  team_b TEXT NOT NULL,
  venue TEXT,
  overs INTEGER NOT NULL DEFAULT 20,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS balls (
  match_id TEXT NOT NULL REFERENCES matches(id),
  seq INTEGER NOT NULL,
  game INTEGER NOT NULL,
  innings INTEGER NOT NULL,
  over_no INTEGER NOT NULL,
  data TEXT NOT NULL,
  commentary TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (match_id, seq)
);
CREATE INDEX IF NOT EXISTS balls_innings ON balls(match_id, innings, over_no);
CREATE INDEX IF NOT EXISTS balls_game ON balls(match_id, game);
CREATE TABLE IF NOT EXISTS predictions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  match_id TEXT NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users(id),
  innings INTEGER NOT NULL,
  over_no INTEGER NOT NULL,
  bucket TEXT NOT NULL CHECK (bucket IN ('0-5','6-10','11+')),
  points INTEGER,
  created_at INTEGER NOT NULL,
  UNIQUE (match_id, user_id, innings, over_no)
);
CREATE INDEX IF NOT EXISTS predictions_over ON predictions(match_id, innings, over_no);
CREATE TABLE IF NOT EXISTS over_results (
  match_id TEXT NOT NULL,
  innings INTEGER NOT NULL,
  over_no INTEGER NOT NULL,
  runs INTEGER NOT NULL,
  bucket TEXT NOT NULL,
  scored_at INTEGER NOT NULL,
  PRIMARY KEY (match_id, innings, over_no)
);
CREATE TABLE IF NOT EXISTS chat (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  match_id TEXT NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users(id),
  name TEXT NOT NULL,
  text TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS chat_match ON chat(match_id, id);
CREATE TABLE IF NOT EXISTS innings_summaries (
  match_id TEXT NOT NULL,
  innings INTEGER NOT NULL,
  data TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (match_id, innings)
);
CREATE TABLE IF NOT EXISTS push_subscriptions (
  endpoint TEXT PRIMARY KEY,
  user_id INTEGER,
  match_id TEXT NOT NULL,
  data TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);
`);

module.exports = db;
