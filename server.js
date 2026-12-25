'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const PORT = Number(process.env.PORT || 3000);
const DATA = process.env.DATA_DIR || '/data';
const USER = process.env.APP_USER || '';
const PASS = process.env.APP_PASSWORD || '';
if (!USER || PASS.length < 10) {
  console.error('Bitte APP_USER und APP_PASSWORD (mindestens 10 Zeichen) setzen.');
  process.exit(1);
}

fs.mkdirSync(DATA, { recursive: true });
const db = new DatabaseSync(path.join(DATA, 'ja-plan.db'));
db.exec('CREATE TABLE IF NOT EXISTS guests (id TEXT PRIMARY KEY, data TEXT NOT NULL)');
const upsert = db.prepare('INSERT INTO guests (id, data) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data');
const remove = db.prepare('DELETE FROM guests WHERE id = ?');
const all = db.prepare('SELECT id, data FROM guests');

const hash = s => crypto.createHash('sha256').update(s).digest();
const expected = hash(`${USER}:${PASS}`);
const failures = new Map(); // IP -> { count, until }

function authorized(req) {
  const [type, value] = (req.headers.authorization || '').split(' ');
  if (type !== 'Basic' || !value) return null;
  return crypto.timingSafeEqual(hash(Buffer.from(value, 'base64').toString()), expected);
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

const page = fs.readFileSync(path.join(__dirname, 'public', 'index.html'));

http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/health') return send(res, 200, 'ok');

    const ip = req.socket.remoteAddress;
    const f = failures.get(ip);
    if (f && f.until > Date.now() && f.count >= 20) return send(res, 429, 'Zu viele Fehlversuche. Bitte später erneut.');
    const ok = authorized(req);
    if (!ok) {
      if (ok === false) {
        const count = f && f.until > Date.now() ? f.count + 1 : 1;
        failures.set(ip, { count, until: Date.now() + 15 * 60_000 });
      }
      return send(res, 401, 'Anmeldung erforderlich', undefined, { 'WWW-Authenticate': 'Basic realm="Ja-Plan", charset="UTF-8"' });
    }
    failures.delete(ip);

    if (req.method === 'GET' && url.pathname === '/') return send(res, 200, page, 'text/html; charset=utf-8');

    if (req.method === 'GET' && url.pathname === '/api/guests') {
      const list = all.all().map(r => ({ id: r.id, ...JSON.parse(r.data) }));
      return send(res, 200, JSON.stringify(list), 'application/json');
    }

    // Schreibzugriffe nur von der eigenen Seite (Schutz vor Cross-Site-Anfragen)
    if (req.method !== 'GET' && req.headers['x-ja-plan'] !== '1') return send(res, 403, 'Nicht erlaubt');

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
}).listen(PORT, () => console.log(`Ja-Plan läuft auf Port ${PORT}`));
