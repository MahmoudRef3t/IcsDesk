/* Proves the device registry survives a restart.
   Starts the server on a scratch file, registers a device, kills the process
   outright (SIGKILL, so no shutdown handler can help), starts it again on the
   same file, and checks the device is still known and still tied to its secret.
   Run from the repo root after `npm install` in server/:  node server/registry-restart-test.mjs */
import { spawn } from 'node:child_process';
import { WebSocket } from 'ws';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const DIR = path.join(os.tmpdir(), 'icsdesk-registry-test');
const DB = path.join(DIR, 'data.json');
const PORT = 8091;
const BASE = `http://127.0.0.1:${PORT}`;
const ID = '123456789';
const SECRET = 'a'.repeat(64);
const OTHER = 'b'.repeat(64);

let failures = 0;
const check = (ok, what, extra = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${what}${extra ? ' - ' + extra : ''}`);
  if (!ok) failures++;
};
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function start() {
  const child = spawn(process.execPath, ['server.js'], {
    cwd: path.join(process.cwd(), 'server'),
    env: { ...process.env, PORT: String(PORT), DB_FILE: DB },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', d => process.stdout.write('  [server] ' + d));
  child.stderr.on('data', d => process.stdout.write('  [server!] ' + d));
  for (let i = 0; i < 100; i++) {
    try { const r = await fetch(BASE + '/health'); if (r.ok) return child; } catch {}
    await sleep(100);
  }
  throw new Error('server did not come up');
}

function hello(secret) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
    const out = { messages: [], closeCode: null };
    ws.on('open', () => ws.send(JSON.stringify({ type: 'hello', id: ID, secret, name: 'restart-test' })));
    ws.on('message', m => {
      const msg = JSON.parse(m.toString());
      out.messages.push(msg);
      if (msg.type === 'ready' || msg.type === 'hello-fail') { out.done = msg.type; ws.close(); }
    });
    ws.on('close', code => { out.closeCode = code; resolve(out); });
    ws.on('error', reject);
    setTimeout(() => { try { ws.close(); } catch {} resolve(out); }, 5000);
  });
}

const health = async () => (await (await fetch(BASE + '/health')).json());

fs.rmSync(DIR, { recursive: true, force: true });
fs.mkdirSync(DIR, { recursive: true });

console.log('--- start 1: register a device');
let srv = await start();
const first = await hello(SECRET);
check(first.done === 'ready', 'a new device registers', first.done);
let h = await health();
check(h.devices === 1, 'the registry holds one device', JSON.stringify(h));
check(fs.existsSync(DB), 'the registry file was written', DB);

console.log('--- kill outright, no shutdown handler runs');
srv.kill('SIGKILL');
await sleep(300);

console.log('--- start 2: same file');
srv = await start();
h = await health();
check(h.devices === 1, 'the device is still registered after the restart', JSON.stringify(h));

const again = await hello(SECRET);
check(again.done === 'ready', 'the same device and secret register again as a returning device', again.done);
check(again.closeCode !== 4004, 'it was not refused by the new-device limiter', String(again.closeCode));

const wrong = await hello(OTHER);
check(wrong.done === 'hello-fail', 'a different secret for the same id is still rejected', wrong.done);
check(wrong.closeCode === 4003, 'and the socket is closed with 4003', String(wrong.closeCode));

srv.kill('SIGKILL');
await sleep(300);

console.log('--- an unreadable registry file is kept, not overwritten');
fs.writeFileSync(DB, '{not json');
srv = await start();
const kept = fs.readdirSync(DIR).filter(f => f.includes('.corrupt-'));
check(kept.length === 1, 'the unreadable file was moved aside', kept.join(','));
srv.kill('SIGKILL');

fs.rmSync(DIR, { recursive: true, force: true });
console.log(failures ? `\nRESULT: FAIL (${failures})` : '\nRESULT: PASS - the registry survives a restart');
process.exit(failures ? 1 : 0);
