'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const PORT = Number(process.env.PORT || 3000);
const DATA = process.env.DATA_DIR || '/data';
const SESSION_MS = 30 * 24 * 60 * 60_000;
const ROLES = ['admin', 'edit', 'view'];

fs.mkdirSync(DATA, { recursive: true });
const db = new DatabaseSync(path.join(DATA, 'ja-plan.db'));
db.exec('CREATE TABLE IF NOT EXISTS guests (id TEXT PRIMARY KEY, data TEXT NOT NULL)');
const upsert = db.prepare('INSERT INTO guests (id, data) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data');
const remove = db.prepare('DELETE FROM guests WHERE id = ?');
const all = db.prepare('SELECT id, data FROM guests');

db.exec(`CREATE TABLE IF NOT EXISTS users (name TEXT PRIMARY KEY, hash TEXT NOT NULL, role TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, name TEXT NOT NULL, expires INTEGER NOT NULL)`);

const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const scrypt = require('node:util').promisify(crypto.scrypt);
async function hashPassword(pw, salt = crypto.randomBytes(16).toString('hex')) {
  return `${salt}:${(await scrypt(pw, salt, 64)).toString('hex')}`;
}
async function verify(pw, stored) {
  const next = await hashPassword(pw, stored.split(':')[0]);
  return crypto.timingSafeEqual(Buffer.from(next), Buffer.from(stored));
}
const userName = v => (typeof v === 'string' ? v.trim().toLowerCase().slice(0, 40) : '');
const validPassword = v => typeof v === 'string' && v.length >= 10 && v.length <= 200;

const findUser = db.prepare('SELECT * FROM users WHERE name = ?');
const saveUser = db.prepare('INSERT INTO users (name, hash, role) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET hash = excluded.hash, role = excluded.role');
const dropSessions = db.prepare('DELETE FROM sessions WHERE name = ?');

// Erstes Admin-Konto aus den Umgebungsvariablen (auch zum Zurücksetzen mit APP_RESET=1)
async function bootstrap() {
  const empty = !db.prepare('SELECT 1 FROM users LIMIT 1').get();
  if (!empty && process.env.APP_RESET !== '1') return;
  const name = userName(process.env.APP_USER);
  const pw = process.env.APP_PASSWORD;
  if (!name || !validPassword(pw)) {
    console.error('Bitte APP_USER und APP_PASSWORD (mindestens 10 Zeichen) setzen.');
    process.exit(1);
  }
  saveUser.run(name, await hashPassword(pw), 'admin');
  dropSessions.run(name);
}

const failures = new Map(); // IP + Name -> { count, until }
let dummy;

const cookieToken = req => /(?:^|;\s*)japlan=([a-f0-9]{64})/.exec(req.headers.cookie || '')?.[1];
function currentUser(req) {
  const token = cookieToken(req);
  if (!token) return null;
  return db.prepare('SELECT users.name, users.role FROM sessions JOIN users USING (name) WHERE token = ? AND expires > ?')
    .get(sha(token), Date.now()) || null;
}
function cookie(req, value, maxAge) {
  const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  return `japlan=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${secure}`;
}

function send(res, status, body = '', type = 'text/plain; charset=utf-8', extra = {}) {
  res.writeHead(status, {
    'Content-Type': type,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    ...extra,
  });
  res.end(body);
}

function clean(g) {
  const text = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
  const name = text(g?.name, 80);
  if (!name) return null;
  return {
    name,
    rel: ['fam', 'freund', 'arbeit', 'bekannt', 'sonst'].includes(g.rel) ? g.rel : 'sonst',
    prio: ['A', 'B', 'C'].includes(g.prio) ? g.prio : 'C',
    group: text(g.group, 40) || crypto.randomUUID(),
    memo: text(g.memo, 300),
    kids: Number.isInteger(g.kids) ? Math.min(15, Math.max(0, g.kids)) : 0,
    at: Number.isFinite(g.at) ? g.at : Date.now(),
  };
}

function readJson(req, max = 1_000_000) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', c => {
      size += c.length;
      if (size > max) { reject(new Error('zu groß')); req.destroy(); }
      else chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString())); } catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

const read = f => fs.readFileSync(path.join(__dirname, 'public', f));
const page = read('index.html');
const loginPage = read('login.html');

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/health') return send(res, 200, 'ok');

    const html = 'text/html; charset=utf-8';
    const json = (status, data, extra) => send(res, status, JSON.stringify(data), 'application/json', extra);
    // Schreibzugriffe nur von der eigenen Seite (Schutz vor Cross-Site-Anfragen)
    if (req.method !== 'GET' && req.headers['x-ja-plan'] !== '1') return send(res, 403, 'Nicht erlaubt');

    if (req.method === 'GET' && url.pathname === '/login') return send(res, 200, loginPage, html);
    if (req.method === 'POST' && url.pathname === '/api/login') {
      const body = await readJson(req, 2000);
      const name = userName(body?.name);
      const key = `${req.socket.remoteAddress} ${name}`;
      let f = failures.get(key);
      if (!f || f.until < Date.now()) f = { count: 0, until: Date.now() + 15 * 60_000 };
      if (f.count >= 10) return send(res, 429, 'Zu viele Fehlversuche. Bitte in 15 Minuten erneut.');
      f.count++; // vor dem Prüfen zählen, damit parallele Versuche nicht durchrutschen
      failures.set(key, f);
      const user = findUser.get(name);
      const ok = await verify(String(body?.password ?? '').slice(0, 200), user ? user.hash : dummy);
      if (!user || !ok) return send(res, 401, 'Name oder Passwort ist falsch.');
      failures.delete(key);
      db.prepare('DELETE FROM sessions WHERE expires < ?').run(Date.now());
      const token = crypto.randomBytes(32).toString('hex');
      db.prepare('INSERT INTO sessions VALUES (?, ?, ?)').run(sha(token), name, Date.now() + SESSION_MS);
      return send(res, 204, '', undefined, { 'Set-Cookie': cookie(req, token, SESSION_MS / 1000) });
    }

    const me = currentUser(req);
    if (!me) {
      if (url.pathname === '/') return send(res, 302, '', undefined, { Location: '/login' });
      return send(res, 401, 'Anmeldung erforderlich');
    }

    if (req.method === 'GET' && url.pathname === '/') return send(res, 200, page, html);
    if (req.method === 'GET' && url.pathname === '/api/me') return json(200, me);
    if (req.method === 'POST' && url.pathname === '/api/logout') {
      db.prepare('DELETE FROM sessions WHERE token = ?').run(sha(cookieToken(req)));
      return send(res, 204, '', undefined, { 'Set-Cookie': cookie(req, '', 0) });
    }
    if (req.method === 'POST' && url.pathname === '/api/password') {
      const body = await readJson(req, 2000);
      const user = findUser.get(me.name);
      if (!(await verify(String(body?.old ?? '').slice(0, 200), user.hash))) return send(res, 400, 'Das alte Passwort ist falsch.');
      if (!validPassword(body?.password)) return send(res, 400, 'Mindestens 10 Zeichen.');
      saveUser.run(me.name, await hashPassword(body.password), me.role);
      db.prepare('DELETE FROM sessions WHERE name = ? AND token != ?').run(me.name, sha(cookieToken(req)));
      return send(res, 204);
    }

    if (url.pathname === '/api/users' || url.pathname.startsWith('/api/users/')) {
      if (me.role !== 'admin') return send(res, 403, 'Nur für Admins');
      if (req.method === 'GET') return json(200, db.prepare('SELECT name, role FROM users ORDER BY name').all());
      if (req.method === 'POST') {
        const body = await readJson(req, 2000);
        const name = userName(body?.name);
        if (!name || !ROLES.includes(body.role) || !validPassword(body.password)) return send(res, 400, 'Name und Passwort (mindestens 10 Zeichen) angeben.');
        const hashed = await hashPassword(body.password);
        if (findUser.get(name)) return send(res, 400, 'Diesen Namen gibt es schon.');
        saveUser.run(name, hashed, body.role);
        return send(res, 204);
      }
      if (req.method === 'DELETE') {
        const name = decodeURIComponent(url.pathname.slice('/api/users/'.length));
        if (name === me.name) return send(res, 400, 'Das eigene Konto kann nicht gelöscht werden.');
        dropSessions.run(name);
        db.prepare('DELETE FROM users WHERE name = ?').run(name);
        return send(res, 204);
      }
    }

    if (req.method !== 'GET' && me.role === 'view') return send(res, 403, 'Nur Lesezugriff');

    if (req.method === 'GET' && url.pathname === '/api/guests') {
      const list = all.all().map(r => ({ id: r.id, ...JSON.parse(r.data) }));
      return send(res, 200, JSON.stringify(list), 'application/json');
    }

    const m = url.pathname.match(/^\/api\/guests\/([A-Za-z0-9_-]{1,40})$/);
    if (m && req.method === 'PUT') {
      const g = clean(await readJson(req));
      if (!g) return send(res, 400, 'Name fehlt');
      upsert.run(m[1], JSON.stringify(g));
      return send(res, 204);
    }
    if (m && req.method === 'DELETE') {
      remove.run(m[1]);
      return send(res, 204);
    }
    if (req.method === 'POST' && url.pathname === '/api/import') {
      const list = await readJson(req);
      if (!Array.isArray(list)) return send(res, 400, 'Liste erwartet');
      let n = 0;
      for (const item of list) {
        const g = clean(item);
        if (!g) continue;
        const id = /^[A-Za-z0-9_-]{1,40}$/.test(item.id) ? item.id : crypto.randomUUID();
        upsert.run(id, JSON.stringify(g));
        n++;
      }
      return send(res, 200, JSON.stringify({ imported: n }), 'application/json');
    }
    send(res, 404, 'Nicht gefunden');
  } catch {
    if (!res.headersSent) send(res, 400, 'Ungültige Anfrage');
  }
});

bootstrap().then(async () => {
  dummy = await hashPassword(crypto.randomUUID());
  server.listen(PORT, () => console.log(`Ja-Plan läuft auf Port ${PORT}`));
});
