// Password hashing (scrypt) and bearer-token sessions stored in SQLite.
// Tokens (not cookies) because the frontend runs on a different domain than this API.
import crypto from 'node:crypto';
import { randomId, nowIso, HttpError } from './util.js';

const SESSION_DAYS = 30;

export function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$16384$${salt.toString('base64')}$${hash.toString('base64')}`;
}

export function verifyPassword(password, stored) {
  const [alg, n, saltB64, hashB64] = String(stored).split('$');
  if (alg !== 'scrypt') return false;
  const expected = Buffer.from(hashB64, 'base64');
  const actual = crypto.scryptSync(password, Buffer.from(saltB64, 'base64'), expected.length, { N: Number(n), r: 8, p: 1 });
  return crypto.timingSafeEqual(expected, actual);
}

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

export function createSession(db, userId) {
  const token = crypto.randomBytes(32).toString('base64url');
  const expires = new Date(Date.now() + SESSION_DAYS * 864e5).toISOString();
  db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)').run(sha256(token), userId, expires, nowIso());
  // Opportunistic cleanup of expired sessions.
  db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(nowIso());
  return { token, expires };
}

function bearer(req) {
  const m = /^Bearer\s+([\w-]{20,200})$/i.exec(String(req.headers.authorization || '').trim());
  return m ? m[1] : null;
}

export function destroySession(db, req) {
  const token = bearer(req);
  if (token) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(token));
}

export function currentUser(db, req) {
  const token = bearer(req);
  if (!token) return null;
  const row = db
    .prepare('SELECT u.id, u.email, u.name, u.role, s.expires_at FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?')
    .get(sha256(token));
  if (!row || row.expires_at < nowIso()) return null;
  return { id: row.id, email: row.email, name: row.name, role: row.role };
}

export function createUser(db, { email, name, password, role = 'editor' }) {
  email = String(email || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HttpError(400, 'Enter a valid email address');
  if (String(password || '').length < 8) throw new HttpError(400, 'Use a password with at least 8 characters');
  if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(email)) throw new HttpError(409, 'A user with this email already exists');
  const id = randomId(12);
  db.prepare('INSERT INTO users (id, email, name, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
    id,
    email,
    String(name || '').slice(0, 120),
    hashPassword(String(password)),
    role,
    nowIso(),
  );
  return { id, email, name, role };
}

// Simple in-memory brake on password guessing: 10 failed attempts per IP per 15 minutes.
const attempts = new Map();
export function checkLoginRate(ip) {
  const now = Date.now();
  const entry = attempts.get(ip);
  if (entry && now - entry.first > 15 * 60e3) attempts.delete(ip);
  const e = attempts.get(ip);
  if (e && e.count >= 10) throw new HttpError(429, 'Too many failed sign-in attempts. Try again in 15 minutes.');
}
export function noteLoginFailure(ip) {
  const e = attempts.get(ip) || { count: 0, first: Date.now() };
  e.count++;
  attempts.set(ip, e);
}
export function clearLoginFailures(ip) {
  attempts.delete(ip);
}
