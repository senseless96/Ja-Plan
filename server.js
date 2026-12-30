'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { preview } = require('./preview');

const PORT = Number(process.env.PORT || 3000);
const DATA = process.env.DATA_DIR || '/data';
const SESSION_MS = 30 * 24 * 60 * 60_000;
const ROLES = ['admin', 'edit', 'view'];

fs.mkdirSync(DATA, { recursive: true });
const db = new DatabaseSync(path.join(DATA, 'ja-plan.db'));
const COLLS = ['guests', 'tasks', 'costs', 'vendors', 'tables', 'rules', 'timeline', 'ideas', 'settings', 'locations'];
db.exec('CREATE TABLE IF NOT EXISTS docs (coll TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (coll, id))');
// Gäste aus der ersten Version übernehmen
if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'guests'").get()) {
  db.exec("INSERT OR IGNORE INTO docs SELECT 'guests', id, data FROM guests; DROP TABLE guests");
}
const upsert = db.prepare('INSERT INTO docs VALUES (?, ?, ?) ON CONFLICT(coll, id) DO UPDATE SET data = excluded.data');
const remove = db.prepare('DELETE FROM docs WHERE coll = ? AND id = ?');
const all = db.prepare('SELECT coll, id, data FROM docs');
const validId = id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(id);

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

// Nur bekannte Feldtypen speichern: Text, Zahlen, Ja/Nein
function clean(coll, item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
  const out = {};
  for (const [k, v] of Object.entries(item).slice(0, 30)) {
    if (k === 'id' || k === '__proto__') continue;
    if (typeof v === 'string') out[k] = v.slice(0, coll === 'locations' ? 1000 : 600);
    else if (typeof v === 'boolean' || Number.isFinite(v)) out[k] = v;
  }
  if (coll === 'guests') {
    if (typeof out.name !== 'string' || !out.name.trim()) return null;
    for (const k of ['plus', 'kids']) out[k] = Number.isInteger(out[k]) ? Math.min(15, Math.max(0, out[k])) : 0;
    out.kidsSmall = Number.isInteger(out.kidsSmall) ? Math.min(out.kids, Math.max(0, out.kidsSmall)) : 0;
    if (!['A', 'B', 'C'].includes(out.prio)) out.prio = 'C';
    if (!out.group) out.group = crypto.randomUUID();
    if (!Number.isFinite(out.at)) out.at = Date.now();
  }
  return out;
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

    const font = url.pathname.match(/^\/fonts\/([a-z0-9-]+\.woff2)$/);
    if (req.method === 'GET' && font) return send(res, 200, fs.readFileSync(path.join(__dirname, 'public', 'fonts', font[1])), 'font/woff2', { 'Cache-Control': 'max-age=31536000' });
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
    if (req.method === 'GET' && url.pathname === '/api/names') return json(200, db.prepare('SELECT name FROM users ORDER BY name').all().map(u => u.name));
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

    if (req.method === 'GET' && url.pathname === '/api/data') {
      const out = Object.fromEntries(COLLS.map(c => [c, []]));
      for (const r of all.all()) out[r.coll]?.push({ ...JSON.parse(r.data), id: r.id });
      return json(200, out);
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

    const image = url.pathname.match(/^\/photos\/([a-f0-9-]{36})$/);
    if (req.method === 'GET' && image) {
      const file = path.join(DATA, 'photos', `${image[1]}.jpg`);
      if (!fs.existsSync(file)) return send(res, 404, 'Nicht gefunden');
      return send(res, 200, fs.readFileSync(file), 'image/jpeg', { 'Cache-Control': 'private, max-age=86400' });
    }

    const offer = url.pathname.match(/^\/files\/([a-f0-9-]{36})$/);
    if (req.method === 'GET' && offer) {
      const file = path.join(DATA, 'files', `${offer[1]}.pdf`);
      if (!fs.existsSync(file)) return send(res, 404, 'Nicht gefunden');
      return send(res, 200, fs.readFileSync(file), 'application/pdf', { 'Cache-Control': 'private, max-age=86400', 'Content-Disposition': 'inline' });
    }

    if (req.method !== 'GET' && me.role === 'view') return send(res, 403, 'Nur Lesezugriff');

    // Angebote als PDF
    const files = path.join(DATA, 'files');
    const pdf = url.pathname.match(/^\/(?:api\/)?files\/([a-f0-9-]{36})$/);
    if (req.method === 'POST' && url.pathname === '/api/files') {
      const chunks = [];
      let size = 0;
      for await (const c of req) {
        size += c.length;
        if (size > 15_000_000) return send(res, 413, 'PDF zu groß');
        chunks.push(c);
      }
      const body = Buffer.concat(chunks);
      if (body.subarray(0, 5).toString() !== '%PDF-') return send(res, 400, 'Nur PDF-Dateien');
      const id = crypto.randomUUID();
      fs.mkdirSync(files, { recursive: true });
      fs.writeFileSync(path.join(files, `${id}.pdf`), body);
      return json(200, { id });
    }
    if (pdf && req.method === 'DELETE') {
      fs.rmSync(path.join(files, `${pdf[1]}.pdf`), { force: true });
      return send(res, 204);
    }

    const photos = path.join(DATA, 'photos');
    const photo = url.pathname.match(/^\/(?:api\/)?photos\/([a-f0-9-]{36})$/);
    if (req.method === 'POST' && url.pathname === '/api/photos') {
      const chunks = [];
      let size = 0;
      for await (const c of req) {
        size += c.length;
        if (size > 3_000_000) return send(res, 413, 'Foto zu groß');
        chunks.push(c);
      }
      const body = Buffer.concat(chunks);
      if (body[0] !== 0xff || body[1] !== 0xd8 || body[2] !== 0xff) return send(res, 400, 'Nur JPEG-Fotos');
      const id = crypto.randomUUID();
      fs.mkdirSync(photos, { recursive: true });
      fs.writeFileSync(path.join(photos, `${id}.jpg`), body);
      return json(200, { id });
    }
    if (photo && req.method === 'DELETE') {
      fs.rmSync(path.join(photos, `${photo[1]}.jpg`), { force: true });
      return send(res, 204);
    }

    if (req.method === 'POST' && url.pathname === '/api/preview') {
      const body = await readJson(req, 4000);
      try {
        return json(200, await preview(String(body?.url ?? '')));
      } catch {
        return send(res, 400, 'Die Seite ließ sich nicht lesen.');
      }
    }

    const m = url.pathname.match(/^\/api\/data\/([a-z]+)\/([A-Za-z0-9_-]{1,40})$/);
    if (m && COLLS.includes(m[1])) {
      if (req.method === 'PUT') {
        const item = clean(m[1], await readJson(req));
        if (!item) return send(res, 400, 'Ungültiger Eintrag');
        // Neue Gäste bekommen den angemeldeten Namen, falls keiner angegeben ist
        if (m[1] === 'guests' && !item.by && !db.prepare('SELECT 1 FROM docs WHERE coll = ? AND id = ?').get(m[1], m[2])) item.by = me.name;
        upsert.run(m[1], m[2], JSON.stringify(item));
        return send(res, 204);
      }
      if (req.method === 'DELETE') {
        remove.run(m[1], m[2]);
        return send(res, 204);
      }
    }
    if (req.method === 'POST' && url.pathname === '/api/import') {
      const body = await readJson(req, 5_000_000);
      const source = Array.isArray(body) ? { guests: body } : body; // alte Sicherung: nur Gäste
      let n = 0;
      for (const coll of COLLS) {
        for (const item of Array.isArray(source?.[coll]) ? source[coll] : []) {
          const value = clean(coll, item);
          if (!value) continue;
          upsert.run(coll, validId(item.id) ? item.id : crypto.randomUUID(), JSON.stringify(value));
          n++;
        }
      }
      if (!n) return send(res, 400, 'Keine Einträge gefunden');
      return json(200, { imported: n });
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
