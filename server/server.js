// Ics Desk server: device registry + signaling (WebRTC handshake relay).
// No accounts. Every device generates its own permanent 9-digit ID and a secret on first launch;
// the server only remembers sha256(secret) so nobody else can claim that ID.
// Screen, audio, input, chat and files travel peer-to-peer, NOT through this server.
const express = require('express');
const cors = require('cors');
const http = require('http');
const { WebSocketServer } = require('ws');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 8080;
/* The registry of device IDs lives in a file, so a restart does not turn every
   returning device into a brand new one (which the new-device limiter can then
   refuse, and which the user feels as "my devices cannot connect"). The path is
   configurable so a host that mounts a disk can point it there: DATA_DIR is the
   directory, DB_FILE the whole path, and the default keeps the old behaviour of
   a file next to the server. */
const DATA_DIR = process.env.DATA_DIR || __dirname;
const DB_FILE = process.env.DB_FILE || path.join(DATA_DIR, 'data.json');
const YEAR = 365 * 24 * 3600 * 1000;

let db = { devices: {} };
try {
  db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
} catch (e) {
  if (e.code !== 'ENOENT') {
    /* An unreadable registry is kept, not overwritten: it may be recoverable by
       hand, and silently starting empty is how a real file gets lost. */
    const bad = DB_FILE + '.corrupt-' + Date.now();
    try { fs.renameSync(DB_FILE, bad); console.error('registry: unreadable, kept as ' + bad); } catch {}
  }
}
db.devices = db.devices || {};
for (const [id, d] of Object.entries(db.devices)) if (Date.now() - (d.seen || d.created || 0) > YEAR) delete db.devices[id];
const loadedDevices = Object.keys(db.devices).length;

// Atomic save: write a temp file, fsync it, rename over the real one.
let saveTimer;
function flush() {
  try {
    fs.mkdirSync(path.dirname(DB_FILE), { recursive: true });
    const tmp = DB_FILE + '.tmp';
    const fd = fs.openSync(tmp, 'w');
    fs.writeSync(fd, JSON.stringify(db));
    try { fs.fsyncSync(fd); } catch {}
    fs.closeSync(fd);
    fs.renameSync(tmp, DB_FILE);
  } catch (e) { console.error('registry save failed: ' + e.message); }
}
const save = () => { clearTimeout(saveTimer); saveTimer = setTimeout(flush, 300); };
const saveNow = () => { clearTimeout(saveTimer); flush(); };
flush();
/* A process killed outright never runs the shutdown handler, so the registry is
   also written on a timer. Three hundred milliseconds of "seen" timestamps is
   nothing; a new device is written immediately. */
setInterval(flush, 30000);
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { saveNow(); process.exit(0); });
process.on('exit', () => { try { saveNow(); } catch (e) {} });
console.log('registry: ' + loadedDevices + ' device(s) loaded from ' + DB_FILE);
process.on('uncaughtException', e => console.error('uncaught:', e));
process.on('unhandledRejection', e => console.error('unhandled:', e));

const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');
const cleanName = n => String(n || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 30) || 'جهاز';

const app = express();
app.use(cors());
const online = new Map();   // id -> { ws, name }
const pairs = new Map();    // id -> peer id (active sessions)
const pending = new Map();  // "target>requester" -> timestamp
app.get('/health', (_q, r) => r.json({ ok: true, online: online.size, devices: Object.keys(db.devices).length }));

// ICE servers for the app: STUN is public, TURN credentials come from the host's
// environment (TURN_URLS, TURN_USERNAME, TURN_CREDENTIAL) so they are never in
// the repository. Without them the app still works wherever a direct connection
// is possible.
app.get('/ice', (_q, r) => {
  const urls = String(process.env.TURN_URLS || '').split(',').map(v => v.trim()).filter(Boolean);
  const username = process.env.TURN_USERNAME || '';
  const credential = process.env.TURN_CREDENTIAL || '';
  const out = [{ urls: 'stun:stun.relay.metered.ca:80' }];
  if (urls.length && username && credential) {
    for (const u of urls) out.push({ urls: u, username, credential });
  }
  r.set('Cache-Control', 'no-store');
  r.json(out);
});

// ---- small in-memory rate limiters
const buckets = new Map();
function hit(key, max, windowMs) {
  const now = Date.now();
  const list = (buckets.get(key) || []).filter(t => now - t < windowMs);
  list.push(now); buckets.set(key, list);
  return list.length > max;
}

const HELLO_PER_ID = +(process.env.HELLO_PER_ID || 30);     // successful registrations per device in the window
const HELLO_PER_IP = +(process.env.HELLO_PER_IP || 240);    // backstop for one address in the window
const NEW_PER_IP = +(process.env.NEW_PER_IP || 60);         // brand new devices per address per hour
const HELLO_WINDOW = +(process.env.HELLO_WINDOW_MS || 600000);

/* Peek without recording, then record only what was allowed. A refused device must not
   feed its own counter, or a phone that keeps retrying stays locked out for good. */
function over(key, max, windowMs) {
  const now = Date.now();
  const list = (buckets.get(key) || []).filter(t => now - t < windowMs);
  if (list.length) buckets.set(key, list); else buckets.delete(key);
  return list.length >= max;
}
function record(key) {
  const now = Date.now();
  const list = buckets.get(key) || [];
  list.push(now);
  buckets.set(key, list);
}

/* Say why, then close, then make sure the socket really goes away: a close frame can be
   swallowed on the way out, and then the client just sees silence. */
function refuse(ws, message) {
  try { ws.send(JSON.stringify({ type: 'error', message, code: 4004 })); } catch (e) { }
  try { ws.close(4004, 'too-many'); } catch (e) { }
  setTimeout(() => { try { ws.terminate(); } catch (e) { } }, 1000);
}

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 128 * 1024 });

const sendTo = (id, m) => {
  const c = online.get(id);
  if (c && c.ws.readyState === 1) { c.ws.send(JSON.stringify(m)); return true; }
  return false;
};

wss.on('connection', (ws, req) => {
  const ip = (process.env.TRUST_PROXY && String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()) || req.socket.remoteAddress;
  let id = null, name = '';
  ws.alive = true;
  ws.on('pong', () => { ws.alive = true; });
  const helloTimer = setTimeout(() => { if (!id) ws.close(4000); }, 8000);
  const err = message => ws.send(JSON.stringify({ type: 'error', message }));
  let n = 0;
  const rl = setInterval(() => { n = 0; }, 1000);

  ws.on('message', raw => {
    if (++n > 100) return ws.terminate();
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (m.type === 'ping') return ws.send('{"type":"pong"}');

    // ---------- first message must be hello ----------
    if (!id) {
      if (m.type !== 'hello') return;
      const did = String(m.id || ''), secret = String(m.secret || '');
      if (!/^\d{9}$/.test(did) || did[0] === '0' || !/^[0-9a-f]{64}$/.test(secret)) return ws.close(4003);
      /* Rate limit the registration by device ID, not by network: one phone retrying
         must never lock out every device behind the same address (mobile carriers put
         thousands of phones behind one). A loose per-address cap stays as a backstop
         against someone cycling through IDs. */
      if (over('hello:id:' + did, HELLO_PER_ID, HELLO_WINDOW)) return refuse(ws, 'طلبات كثيرة، انتظر دقيقة');
      if (hit('hello:ip:' + ip, HELLO_PER_IP, HELLO_WINDOW)) return refuse(ws, 'طلبات كثيرة، انتظر دقيقة');
      record('hello:id:' + did);
      const h = sha(secret);
      const rec = db.devices[did];
      if (!rec) {
        if (hit('new:ip:' + ip, NEW_PER_IP, 3600000)) return refuse(ws, 'طلبات كثيرة، انتظر دقيقة');
        db.devices[did] = { h, created: Date.now(), seen: Date.now() };
        saveNow();   // a new registration goes to disk at once, not in 300ms
      } else {
        const a = Buffer.from(rec.h), b = Buffer.from(h);
        if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) { ws.send('{"type":"hello-fail"}'); return ws.close(4003); }
        rec.seen = Date.now();
        save();
      }
      clearTimeout(helloTimer);
      const old = online.get(did);
      if (old && old.ws !== ws) old.ws.close(4002);
      id = did; name = cleanName(m.name);
      online.set(id, { ws, name });
      ws.send(JSON.stringify({ type: 'ready' }));
      return;
    }

    const t = String(m.to || '');
    switch (m.type) {
      case 'request':
        if (!/^\d{9}$/.test(t) || t === id) return err('معرّف غير صالح');
        if (hit('req:' + id, 12, 60000)) return err('طلبات كثيرة، انتظر دقيقة');
        if (pairs.has(id)) return err('أنت في جلسة بالفعل');
        if (!online.has(t)) return err('الجهاز غير متصل أو المعرّف غير صحيح');
        if (pairs.has(t)) return err('الجهاز مشغول بجلسة أخرى');
        pending.set(`${t}>${id}`, Date.now());
        sendTo(t, { type: 'incoming', from: id, name });
        break;
      case 'answer-request': {
        const key = `${id}>${t}`;
        const ts = pending.get(key);
        if (!ts || Date.now() - ts > 5 * 60000) return;
        pending.delete(key);
        if (m.accept) {
          if (pairs.has(id) || pairs.has(t)) return sendTo(t, { type: 'error', message: 'الجهاز مشغول بجلسة أخرى' });
          pairs.set(id, t); pairs.set(t, id);
        }
        sendTo(t, { type: 'request-result', from: id, name, accept: !!m.accept, mode: m.mode === 'view' ? 'view' : 'control' });
        break;
      }
      case 'signal':
        if (pairs.get(id) === t) sendTo(t, { type: 'signal', from: id, data: m.data });
        break;
      case 'end':
        if (pairs.get(id) === t) { pairs.delete(id); pairs.delete(t); sendTo(t, { type: 'ended', from: id }); }
        break;
    }
  });

  ws.on('close', () => {
    clearInterval(rl); clearTimeout(helloTimer);
    if (!id || !online.get(id) || online.get(id).ws !== ws) return;
    online.delete(id);
    const p = pairs.get(id);
    if (p) { pairs.delete(id); pairs.delete(p); sendTo(p, { type: 'ended', from: id }); }
  });
});

setInterval(() => {
  wss.clients.forEach(ws => { if (!ws.alive) return ws.terminate(); ws.alive = false; ws.ping(); });
  const now = Date.now();
  for (const [k, t] of pending) if (now - t > 5 * 60000) pending.delete(k);
  for (const [k, v] of buckets) { const f = v.filter(t => now - t < 3600000); f.length ? buckets.set(k, f) : buckets.delete(k); }
}, 30000);

server.listen(PORT, () => console.log(`Ics Desk server on :${PORT}`));
