'use strict';
// Liest Name, Adresse und Kontakt von einer Location-Webseite.
// Der Server steht im Heimnetz, deshalb sind nur öffentliche Ziele erlaubt.
const http = require('node:http');
const https = require('node:https');
const dns = require('node:dns');
const net = require('node:net');
const zlib = require('node:zlib');

function isPublic(ip) {
  if (net.isIPv4(ip)) {
    const [a, b, c] = ip.split('.').map(Number);
    return !(a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
      (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
      (a === 203 && b === 0 && c === 113));
  }
  const s = ip.toLowerCase();
  return /^[23][0-9a-f]{3}:/.test(s) && !s.startsWith('2002:') && !s.startsWith('2001:db8:') && !s.startsWith('2001:0:');
}

// Prüft die Adresse, mit der wirklich verbunden wird
function lookup(host, options, callback) {
  dns.lookup(host, { all: true }, (err, list) => {
    if (err) return callback(err);
    if (!list.length || !list.every(e => isPublic(e.address))) return callback(new Error('Adresse nicht erlaubt'));
    if (options.all) return callback(null, list);
    callback(null, list[0].address, list[0].family);
  });
}

function fetchPage(address, redirects = 0) {
  return new Promise((resolve, reject) => {
    const url = new URL(address);
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (!['http:', 'https:'].includes(url.protocol) || url.port || url.username || (net.isIP(host) && !isPublic(host))) {
      return reject(new Error('Adresse nicht erlaubt'));
    }
    const req = (url.protocol === 'https:' ? https : http).get(url, {
      lookup, agent: false, signal: AbortSignal.timeout(8000),
      headers: { 'User-Agent': 'Mozilla/5.0 (Ja-Plan)', Accept: 'text/html', 'Accept-Encoding': 'gzip', 'Accept-Language': 'de' },
    }, res => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirects < 4) {
        res.resume();
        return resolve(fetchPage(new URL(res.headers.location, url).href, redirects + 1));
      }
      if (res.statusCode !== 200 || !String(res.headers['content-type']).includes('text/html')) {
        res.resume();
        return reject(new Error('Keine lesbare Webseite'));
      }
      const chunks = [];
      let size = 0;
      res.on('data', c => { size += c.length; if (size > 2_000_000) req.destroy(new Error('Seite zu groß')); else chunks.push(c); });
      res.on('error', reject);
      res.on('end', () => {
        try {
          let body = Buffer.concat(chunks);
          if (res.headers['content-encoding'] === 'gzip') body = zlib.gunzipSync(body, { maxOutputLength: 4_000_000 });
          const charset = /charset=([\w-]+)/i.exec(res.headers['content-type'])?.[1] || 'utf-8';
          resolve({ html: new TextDecoder(charset).decode(body), url: url.href });
        } catch (e) { reject(e); }
      });
    });
    req.on('error', reject);
  });
}

const ENTITIES = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', nbsp: ' ', auml: 'ä', ouml: 'ö', uuml: 'ü', Auml: 'Ä', Ouml: 'Ö', Uuml: 'Ü', szlig: 'ß', ndash: '–', mdash: '—' };
const decode = s => String(s).replace(/&(#x?[0-9a-f]+|\w+);/gi, (m, e) => {
  if (e[0] !== '#') return ENTITIES[e] ?? m;
  const n = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : Number(e.slice(1));
  return n <= 0x10ffff ? String.fromCodePoint(n) : m;
}).replace(/\s+/g, ' ').trim();

function structured(html) {
  const out = {};
  const walk = node => {
    if (!node || typeof node !== 'object') return;
    const a = node.address;
    if (a && !out.address) {
      out.address = typeof a === 'string' ? a : [a.streetAddress, [a.postalCode, a.addressLocality].filter(Boolean).join(' ')].filter(Boolean).join(', ');
      if (typeof node.name === 'string') out.name = node.name;
    }
    if (typeof node.telephone === 'string') out.phone ||= node.telephone;
    if (typeof node.email === 'string') out.email ||= node.email.replace(/^mailto:/, '');
    if (Number(node.maximumAttendeeCapacity) > 0) out.capacity ||= Number(node.maximumAttendeeCapacity);
    for (const v of Object.values(node)) if (typeof v === 'object') walk(v);
  };
  for (const m of html.matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    try { walk(JSON.parse(m[1])); } catch {}
  }
  return out;
}

function extract(html) {
  const data = structured(html);
  const meta = key => {
    const tag = (html.match(/<meta\b[^>]*>/gi) || []).find(t => new RegExp(`(property|name)=["']${key}["']`, 'i').test(t));
    return tag ? /content=("([^"]*)"|'([^']*)')/i.exec(tag)?.slice(2).find(x => x != null) : '';
  };
  const text = decode(html.replace(/<(script|style|noscript)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<\/?(br|p|div|li|h\d|tr|address|footer)\b[^>]*>/gi, ' | ').replace(/<[^>]+>/g, ' '));
  if (!data.address) {
    const m = /([A-ZÄÖÜ][\wäöüß.\- ]{2,40}?\s\d{1,4}\s?[a-z]?)\s*[,|·•–-]*\s*(?:\|\s*)*(?:D-)?(\d{5})\s+([A-ZÄÖÜ][\wäöüß\-]+(?:\s(?:am|an der|im|bei|ob der)\s[A-ZÄÖÜ][\wäöüß\-]+)?)/.exec(text);
    if (m) data.address = `${m[1].trim()}, ${m[2]} ${m[3]}`;
  }
  const link = scheme => { const m = new RegExp(`href=["']${scheme}:([^"'?]+)`, 'i').exec(html); if (!m) return ''; try { return decodeURIComponent(m[1]); } catch { return m[1]; } };
  const title = meta('og:site_name') || meta('og:title') || /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] || '';
  return {
    name: decode(data.name || title).split(/\s[|–—-]\s/)[0].slice(0, 120),
    address: decode(data.address || '').slice(0, 200),
    phone: decode(data.phone || link('tel')).slice(0, 40),
    email: decode(data.email || link('mailto')).slice(0, 120),
    capacity: data.capacity || 0,
  };
}

async function preview(address) {
  const page = await fetchPage(address);
  const info = extract(page.html);
  // Fehlt die Adresse, auf Anfahrt, Kontakt oder Impressum derselben Seite nachsehen
  if (!info.address) {
    const links = [...page.html.matchAll(/href=["']([^"'#]+)["']/gi)].map(m => m[1]);
    for (const word of ['anfahrt', 'kontakt', 'impressum']) {
      const href = links.find(l => l.toLowerCase().includes(word));
      if (!href) continue;
      try {
        const target = new URL(href, page.url);
        if (target.host !== new URL(page.url).host) continue;
        const more = extract((await fetchPage(target.href)).html);
        for (const k of ['address', 'phone', 'email']) info[k] ||= more[k];
        if (info.address) break;
      } catch {}
    }
  }
  return info;
}

module.exports = { preview, extract, isPublic };
