'use strict';
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const db = require('./db');
const config = require('./config');

const q = {
  byEmail: db.prepare('SELECT * FROM users WHERE email = ?'),
  byId: db.prepare('SELECT * FROM users WHERE id = ?'),
  insert: db.prepare('INSERT INTO users (email,name,password_hash,role,created_at) VALUES (?,?,?,?,?)'),
  setRole: db.prepare('UPDATE users SET role = ? WHERE id = ?'),
};

const publicUser = (u) => ({ id: u.id, email: u.email, name: u.name, role: u.role });
// JWT secret: JWT_SECRET if set; otherwise one random secret generated on first boot and stored in the
// database, so no secret lives in the repo and every instance sharing the database agrees on it.
let secret = config.jwtSecret;
function jwtSecret() {
  if (secret) return secret;
  db.prepare("INSERT OR IGNORE INTO kv (k, v) VALUES ('jwt_secret', ?)").run(require('crypto').randomBytes(48).toString('hex'));
  secret = db.prepare("SELECT v FROM kv WHERE k = 'jwt_secret'").get().v;
  return secret;
}
const sign = (u) => jwt.sign({ sub: u.id, role: u.role }, jwtSecret(), { expiresIn: config.jwtTtl });
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function fail(status, error) { const e = new Error(error); e.status = status; throw e; }

function signup({ email, password, name } = {}) {
  email = String(email || '').trim().toLowerCase();
  name = String(name || '').trim().replace(/\s+/g, ' ');
  if (!EMAIL_RE.test(email) || email.length > 254) fail(400, 'A valid email is required');
  if (typeof password !== 'string' || password.length < 6 || password.length > 200) fail(400, 'Password must be at least 6 characters');
  if (!name || name.length > 40) fail(400, 'Name is required (max 40 characters)');
  if (q.byEmail.get(email)) fail(409, 'An account with this email already exists');
  // Roles are decided on the server: sign-up is always a fan unless the email is configured as an admin.
  const role = config.adminEmails.includes(email) ? 'admin' : 'fan';
  const info = q.insert.run(email, name, bcrypt.hashSync(password, 10), role, Date.now());
  const user = q.byId.get(Number(info.lastInsertRowid));
  return { token: sign(user), user: publicUser(user) };
}

function login({ email, password } = {}) {
  email = String(email || '').trim().toLowerCase();
  const user = q.byEmail.get(email);
  if (!user || typeof password !== 'string' || !bcrypt.compareSync(password, user.password_hash)) fail(401, 'Invalid email or password');
  return { token: sign(user), user: publicUser(user) };
}

/** Test logins, created on every boot if missing (free hosts wipe the disk on restart). */
function seedAdmin() {
  const existing = q.byEmail.get(config.adminEmail);
  if (existing && existing.role !== 'admin') q.setRole.run('admin', existing.id);
  // OR IGNORE: several instances may boot at the same moment against one database.
  const ins = db.prepare('INSERT OR IGNORE INTO users (email,name,password_hash,role,created_at) VALUES (?,?,?,?,?)');
  if (!existing) ins.run(config.adminEmail, 'Match Admin', bcrypt.hashSync(config.adminPassword, 10), 'admin', Date.now());
  if (config.demoFanEmail && !q.byEmail.get(config.demoFanEmail)) {
    ins.run(config.demoFanEmail, 'Demo Fan', bcrypt.hashSync(config.demoFanPassword, 10), 'fan', Date.now());
  }
}

/** Express middleware. `required=false` attaches req.user when a valid token is present. */
const authenticate = (required = true) => (req, res, next) => {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : null;
  if (token) {
    try {
      const payload = jwt.verify(token, jwtSecret());
      const user = q.byId.get(payload.sub);
      if (user) req.user = publicUser(user); // role read fresh from the DB, never trusted from the token
    } catch { /* invalid token */ }
  }
  if (required && !req.user) return res.status(401).json({ error: 'Authentication required' });
  next();
};

const requireRole = (role) => (req, res, next) => {
  if (!req.user) return res.status(401).json({ error: 'Authentication required' });
  if (req.user.role !== role) return res.status(403).json({ error: `Requires role: ${role}` });
  next();
};

module.exports = { signup, login, seedAdmin, authenticate, requireRole };
