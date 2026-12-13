// NEHub accounts: sign up, sign in, and each person's saved app data.
// Everything lives in one SQLite-backed Durable Object ("Accounts"), declared in wrangler.jsonc,
// so there is nothing to set up in the Cloudflare dashboard.
// Routes (JSON bodies, CORS open):
//   POST /auth/signup  { email, password, name? } -> { token, user }
//   POST /auth/login   { email, password }        -> { token, user }
//   POST /auth/logout  (Authorization: Bearer TOKEN)
//   GET  /me           (Bearer)                    -> { user, data, updated }
//   PUT  /me/data      (Bearer) { data }          -> { ok, updated }
// Passwords are stored as salted PBKDF2-SHA256 hashes, never as text.

import { DurableObject } from 'cloudflare:workers';

const ITER = 20000; // kept modest so sign-in fits the Workers free-plan CPU budget
const MAX_DATA = 900 * 1024; // bytes of saved app data per person
const SESSION_DAYS = 180;

export function isAccountRoute(path) {
  return path.startsWith('/auth/') || path === '/me' || path === '/me/data';
}

export async function handleAccounts(req, env, url, json) {
  if (!env.ACCOUNTS) return json({ error: 'accounts are not set up on this relay yet' }, 503);
  const stub = env.ACCOUNTS.get(env.ACCOUNTS.idFromName('nehub-accounts-v1'));
  let body = null;
  if (req.method === 'POST' || req.method === 'PUT') {
    const raw = await req.text();
    if (raw.length > MAX_DATA + 4096) return json({ error: 'too much data' }, 413);
    try { body = raw ? JSON.parse(raw) : {}; } catch (e) { return json({ error: 'bad JSON' }, 400); }
  }
  const auth = req.headers.get('Authorization') || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  const key = url.pathname + ' ' + req.method;
  let out;
  try {
    if (key === '/auth/signup POST') out = await stub.signup(body.email, body.password, body.name);
    else if (key === '/auth/login POST') out = await stub.login(body.email, body.password);
    else if (key === '/auth/logout POST') out = await stub.logout(token);
    else if (key === '/me GET') out = await stub.me(token);
    else if (key === '/me/data PUT') out = await stub.saveData(token, body.data);
    else return json({ error: 'not found' }, 404);
  } catch (e) {
    return json({ error: 'server error' }, 500);
  }
  return json(out.body, out.status || 200);
}

const enc = new TextEncoder();
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
const rand = (n) => hex(crypto.getRandomValues(new Uint8Array(n)));
async function hashPw(pw, salt) {
  const k = await crypto.subtle.importKey('raw', enc.encode(pw), 'PBKDF2', false, ['deriveBits']);
  return hex(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode(salt), iterations: ITER }, k, 256));
}
async function sha(s) { return hex(await crypto.subtle.digest('SHA-256', enc.encode(s))); }
function same(a, b) { if (a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0; }
const bad = (status, error) => ({ status, body: { error } });

export class Accounts extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, email TEXT UNIQUE, name TEXT, salt TEXT, hash TEXT, created INTEGER, data TEXT, updated INTEGER);
      CREATE TABLE IF NOT EXISTS sessions (tok TEXT PRIMARY KEY, uid TEXT, created INTEGER);
      CREATE TABLE IF NOT EXISTS tries (email TEXT PRIMARY KEY, n INTEGER, at INTEGER);`);
  }
  row(q, ...a) { return this.sql.exec(q, ...a).toArray()[0] || null; }
  pub(u) { return { id: u.id, email: u.email, name: u.name }; }
  async newSession(uid) {
    const tok = rand(32);
    this.sql.exec('INSERT INTO sessions VALUES (?, ?, ?)', await sha(tok), uid, Date.now());
    return tok;
  }
  async user(token) {
    if (!token) return null;
    const s = this.row('SELECT uid, created FROM sessions WHERE tok = ?', await sha(token));
    if (!s || Date.now() - s.created > SESSION_DAYS * 864e5) return null;
    return this.row('SELECT * FROM users WHERE id = ?', s.uid);
  }
  async signup(email, password, name) {
    email = String(email || '').trim().toLowerCase();
    password = String(password || '');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 200) return bad(400, 'Enter a valid email address.');
    if (password.length < 8 || password.length > 200) return bad(400, 'Use a password of at least 8 characters.');
    if (this.row('SELECT id FROM users WHERE email = ?', email)) return bad(409, 'There is already an account with that email. Sign in instead.');
    const id = rand(8), salt = rand(16);
    name = String(name || '').trim().slice(0, 40) || email.split('@')[0];
    this.sql.exec('INSERT INTO users VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)', id, email, name, salt, await hashPw(password, salt), Date.now());
    const u = this.row('SELECT * FROM users WHERE id = ?', id);
    return { body: { token: await this.newSession(id), user: this.pub(u) } };
  }
  async login(email, password) {
    email = String(email || '').trim().toLowerCase();
    const t = this.row('SELECT n, at FROM tries WHERE email = ?', email);
    if (t && t.n >= 8 && Date.now() - t.at < 15 * 60e3) return bad(429, 'Too many tries. Wait 15 minutes and try again.');
    const u = this.row('SELECT * FROM users WHERE email = ?', email);
    if (!u || !same(await hashPw(String(password || ''), u.salt), u.hash)) {
      const n = t && Date.now() - t.at < 15 * 60e3 ? t.n + 1 : 1;
      this.sql.exec('INSERT OR REPLACE INTO tries VALUES (?, ?, ?)', email, n, Date.now());
      return bad(401, 'That email and password don’t match an account.');
    }
    this.sql.exec('DELETE FROM tries WHERE email = ?', email);
    return { body: { token: await this.newSession(u.id), user: this.pub(u) } };
  }
  async logout(token) {
    if (token) this.sql.exec('DELETE FROM sessions WHERE tok = ?', await sha(token));
    return { body: { ok: true } };
  }
  async me(token) {
    const u = await this.user(token);
    if (!u) return bad(401, 'Please sign in again.');
    let data = null;
    try { data = u.data ? JSON.parse(u.data) : null; } catch (e) {}
    return { body: { user: this.pub(u), data, updated: u.updated } };
  }
  async saveData(token, data) {
    const u = await this.user(token);
    if (!u) return bad(401, 'Please sign in again.');
    const s = JSON.stringify(data ?? null);
    if (s.length > MAX_DATA) return bad(413, 'Your saved data is too large.');
    const now = Date.now();
    this.sql.exec('UPDATE users SET data = ?, updated = ? WHERE id = ?', s, now, u.id);
    if (data && typeof data.myName === 'string' && data.myName.trim()) this.sql.exec('UPDATE users SET name = ? WHERE id = ?', data.myName.trim().slice(0, 40), u.id);
    return { body: { ok: true, updated: now } };
  }
}
