#!/usr/bin/env node
/*
 * Ics Desk Windows test harness - a tiny Chrome DevTools Protocol client.
 * Drives a running app instance (launched with --remote-debugging-port) and
 * captures screenshots, renderer console output and page state.
 *
 *   node test/cdp.js wait   <port> [seconds]
 *   node test/cdp.js eval   <port> <snippet> [arg]
 *   node test/cdp.js shot   <port> <outfile.png>
 *   node test/cdp.js mouse  <port> <selector> <fx> <fy>
 *   node test/cdp.js click  <port> <selector> <fx> <fy>
 *   node test/cdp.js key    <port> <Code[,Code...]>
 *   node test/cdp.js watch  <port> <outfile.jsonl>
 */
const http = require('http');
const fs = require('fs');
const path = require('path');

let WebSocket;
try {
  WebSocket = require(path.join(__dirname, '..', 'server', 'node_modules', 'ws'));
} catch (e) {
  WebSocket = require('ws');
}

function get(port, p) {
  return new Promise((res, rej) => {
    const r = http.get({ host: '127.0.0.1', port, path: p, timeout: 5000 }, s => {
      let b = '';
      s.on('data', d => (b += d));
      s.on('end', () => res(b));
    });
    r.on('error', rej);
    r.on('timeout', () => r.destroy(new Error('timeout')));
  });
}

async function pickTarget(port) {
  const list = JSON.parse(await get(port, '/json/list'));
  const pages = list.filter(x => x.type === 'page');
  const t = pages.find(x => /index\.html/.test(x.url || '')) || pages[0] || list[0];
  if (!t) throw new Error('no debuggable target on port ' + port);
  return t;
}

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.seq = 0;
    this.pending = new Map();
    this.onEvent = null;
    ws.on('message', raw => {
      let m;
      try { m = JSON.parse(raw); } catch { return; }
      if (m.id && this.pending.has(m.id)) {
        const p = this.pending.get(m.id);
        this.pending.delete(m.id);
        clearTimeout(p.t);
        if (m.error) p.rej(new Error(m.error.message));
        else p.res(m.result);
      } else if (m.method && this.onEvent) {
        this.onEvent(m);
      }
    });
    ws.on('close', () => { for (const p of this.pending.values()) p.rej(new Error('cdp closed')); this.pending.clear(); });
  }
  send(method, params = {}) {
    const id = ++this.seq;
    return new Promise((res, rej) => {
      const t = setTimeout(() => {
        if (this.pending.has(id)) { this.pending.delete(id); rej(new Error('timeout ' + method)); }
      }, 30000);
      this.pending.set(id, { res, rej, t });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
}

async function connect(port) {
  const t = await pickTarget(port);
  const ws = new WebSocket(t.webSocketDebuggerUrl, { perMessageDeflate: false, maxPayload: 512 * 1024 * 1024 });
  await new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); });
  const c = new CDP(ws);
  c.targetUrl = t.url;
  for (const d of ['Runtime.enable', 'Log.enable', 'Page.enable']) await c.send(d).catch(() => {});
  return c;
}

async function evaluate(c, script, arg) {
  const expr = '(async (ARG) => { ' + script + ' })(' + JSON.stringify(arg === undefined ? null : arg) + ')';
  const r = await c.send('Runtime.evaluate', {
    expression: expr, awaitPromise: true, returnByValue: true, userGesture: true, timeout: 20000
  });
  if (r.exceptionDetails) {
    const d = r.exceptionDetails;
    throw new Error((d.exception && (d.exception.description || d.exception.value)) || d.text || 'evaluate failed');
  }
  return r.result ? r.result.value : null;
}

/* ---------- named snippets run inside the renderer ---------- */
const SNIPPETS = {
  id: `return document.querySelector('#myId').textContent.trim();`,

  state: `
    const q = s => document.querySelector(s);
    const v = q('#screen');
    const S_ = (typeof S !== 'undefined') ? S : null;
    return {
      myId: q('#myId').textContent.trim(),
      devName: q('#devName').textContent.trim(),
      netTxt: q('#netTxt').textContent.trim(),
      netOn: q('#net').classList.contains('on'),
      offlineShown: !q('#offline').classList.contains('hidden'),
      homeVisible: !q('#home').classList.contains('hidden'),
      sessionVisible: !q('#session').classList.contains('hidden'),
      connVisible: !q('#conn').classList.contains('hidden'),
      connPeer: q('#connPeer').textContent.trim(),
      connSteps: [...document.querySelectorAll('.steps li')].map(li => li.className),
      peerInput: q('#peer').value,
      stats: q('#stats').textContent.trim(),
      qDot: q('#qDot').className,
      timer: q('#timer').textContent.trim(),
      hostTimer: q('#hostTimer').textContent.trim(),
      hostTxt: q('#hostTxt').textContent.trim(),
      hostNoteShown: !q('#hostNote').classList.contains('hidden'),
      sessionClass: q('#session').className,
      video: v ? { w: v.videoWidth, h: v.videoHeight, t: v.currentTime, paused: v.paused, readyState: v.readyState } : null,
      toast: q('#toast').textContent.trim(),
      toastHidden: q('#toast').classList.contains('hidden'),
      msgs: [...document.querySelectorAll('#msgs .m')].map(m => m.textContent),
      xfers: [...document.querySelectorAll('#xfers li')].map(l => l.textContent.trim()),
      panelClosed: q('#panel').classList.contains('closed'),
      settingsOpen: q('#setDlg').open,
      theme: document.documentElement.dataset.theme,
      role: S_ ? S_.role : null,
      peerId: S_ ? S_.peerId : null,
      mode: S_ ? S_.mode : null,
      live: S_ ? !!S_.live : null,
      log: (window.__log || []).slice(-30)
    };`,

  'log-install': `
    if (!window.__log) {
      window.__log = [];
      const push = (kind, a) => { try { window.__log.push(kind + ': ' + a.map(x => (x && x.stack) ? x.stack : String(x)).join(' ')); } catch (e) {} };
      const ce = console.error.bind(console), cw = console.warn.bind(console);
      console.error = (...a) => { push('console.error', a); ce(...a); };
      console.warn = (...a) => { push('console.warn', a); cw(...a); };
      window.addEventListener('error', e => push('window.error', [e.message + ' @' + e.filename + ':' + e.lineno]));
      window.addEventListener('unhandledrejection', e => push('unhandledrejection', [e.reason]));
    }
    return window.__log.length;`,

  'get-log': `return (window.__log || []);`,

  'set-peer': `
    const el = document.querySelector('#peer');
    el.value = ARG;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    return el.value;`,

  'clip-open': `
    document.querySelector('#clipOpen').click();
    return { open: document.querySelector('#clipDialog').open };`,

  'clip-send': `
    document.querySelector('#clipSend').click();
    return true;`,

  'clip-state': `
    const o = document.querySelector('#clipOpen');
    return {
      shown: !o.hidden,
      primary: o.classList.contains('primary'),
      dialogOpen: document.querySelector('#clipDialog').open,
      status: document.querySelector('#clipStatus').textContent.trim(),
      sendDisabled: document.querySelector('#clipSend').disabled,
      copyDisabled: document.querySelector('#clipCopy').disabled,
      toast: document.querySelector('#toast').textContent.trim()
    };`,

  'clip-copy': `
    document.querySelector('#clipCopy').click();
    return true;`,

  'settings-server': `
    return {
      srv: document.querySelector('#sSrv').value,
      localShown: !document.querySelector('#sLocalRow').classList.contains('hidden'),
      localChecked: document.querySelector('#sLocal').checked,
      dialogOpen: document.querySelector('#setDlg').open,
      toast: document.querySelector('#toast').textContent.trim(),
      toastHidden: document.querySelector('#toast').classList.contains('hidden')
    };`,

  'set-server': `
    const el = document.querySelector('#sSrv');
    el.value = ARG;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    return el.value;`,

  'save-settings': `
    document.querySelector('#setForm button[value=ok]').click();
    return document.querySelector('#setDlg').open;`,

  'tick-local': `
    const c = document.querySelector('#sLocal');
    c.checked = true;
    c.dispatchEvent(new Event('change', { bubbles: true }));
    return c.checked;`,

  'click-sel': `
    const el = document.querySelector(ARG);
    if (!el) return 'missing:' + ARG;
    el.click();
    return 'clicked:' + ARG;`,

  'focus-video': `
    const v = document.querySelector('#screen');
    v.focus();
    return document.activeElement ? document.activeElement.id : null;`,

  'keys-install': `
    window.__keys = [];
    window.addEventListener('keydown', e => window.__keys.push(e.code), true);
    return true;`,

  'keys-get': `return window.__keys || [];`,

  stats: `
    const S_ = (typeof S !== 'undefined') ? S : null;
    if (!S_ || !S_.pc) return { error: 'no peer connection' };
    const pc = S_.pc;
    const out = { connectionState: pc.connectionState, iceConnectionState: pc.iceConnectionState, signalingState: pc.signalingState };
    const st = await pc.getStats();
    st.forEach(r => {
      if (r.type === 'inbound-rtp' && r.kind === 'video')
        out.inbound = { framesDecoded: r.framesDecoded, framesPerSecond: r.framesPerSecond, bytesReceived: r.bytesReceived, frameWidth: r.frameWidth, frameHeight: r.frameHeight, packetsLost: r.packetsLost };
      if (r.type === 'outbound-rtp' && r.kind === 'video')
        out.outbound = { framesEncoded: r.framesEncoded, framesPerSecond: r.framesPerSecond, bytesSent: r.bytesSent, frameWidth: r.frameWidth, frameHeight: r.frameHeight };
      if (r.type === 'candidate-pair' && r.state === 'succeeded' && r.nominated) out.rttMs = r.currentRoundTripTime != null ? Math.round(r.currentRoundTripTime * 1000) : null;
      if (r.type === 'transport') out.dtlsState = r.dtlsState;
    });
    out.channels = Object.keys(S_.dc || {}).map(k => k + ':' + (S_.dc[k] ? S_.dc[k].readyState : 'none'));
    return out;`,

  'chat-send': `
    const i = document.querySelector('#chatIn');
    i.value = ARG;
    const f = document.querySelector('#chatForm');
    f.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    return i.value;`,

  'file-send': `
    if (typeof queueFiles !== 'function') return 'no queueFiles';
    const bytes = new Uint8Array(Number(ARG));
    for (let i = 0; i < bytes.length; i += 4096) bytes[i] = i & 255;
    const f = new File([bytes], 'ics-test.bin', { type: 'application/octet-stream' });
    queueFiles([f]);
    return f.size;`,

  'settings-open': `document.querySelector('#btnSet').click(); return document.querySelector('#setDlg').open;`,
  'settings-close': `document.querySelector('#setDlg').close(); return document.querySelector('#setDlg').open;`,
  'theme': `
    const b = document.querySelector('#themeSeg button[data-t="' + ARG + '"]');
    b.click();
    return document.documentElement.dataset.theme;`,
  'panel-open': `if (document.querySelector('#panel').classList.contains('closed')) document.querySelector('#btnPanel').click(); return document.querySelector('#panel').className;`,
  'panel-close': `if (!document.querySelector('#panel').classList.contains('closed')) document.querySelector('#panelX').click(); return document.querySelector('#panel').className;`,

  'rect': `
    const e = document.querySelector(ARG);
    if (!e) return null;
    const r = e.getBoundingClientRect();
    return { x: r.left, y: r.top, w: r.width, h: r.height };`
};

const KEYMAP = {};
'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('').forEach((ch, i) => {
  KEYMAP['Key' + ch] = { key: ch.toLowerCase(), vk: 65 + i, text: ch.toLowerCase() };
});
'0123456789'.split('').forEach((ch, i) => {
  KEYMAP['Digit' + ch] = { key: ch, vk: 48 + i, text: ch };
});

async function main() {
  const [cmd, portArg, a1, a2, a3] = process.argv.slice(2);
  const port = Number(portArg);

  if (cmd === 'wait') {
    const secs = Number(a1 || 60);
    const end = Date.now() + secs * 1000;
    while (Date.now() < end) {
      try {
        const t = await pickTarget(port);
        console.log(JSON.stringify({ ok: true, url: t.url, title: t.title }));
        return;
      } catch (e) { await new Promise(r => setTimeout(r, 1000)); }
    }
    console.log(JSON.stringify({ ok: false, error: 'no devtools endpoint on port ' + port + ' after ' + secs + 's' }));
    process.exit(2);
  }

  if (cmd === 'watch') {
    const out = a1;
    const c = await connect(port);
    const write = o => { try { fs.appendFileSync(out, JSON.stringify(o) + '\n'); } catch (e) {} };
    c.onEvent = m => {
      if (m.method === 'Runtime.consoleAPICalled') {
        write({ t: new Date().toISOString(), kind: 'console.' + m.params.type, text: (m.params.args || []).map(x => x.value !== undefined ? x.value : (x.description || x.type)).join(' ') });
      } else if (m.method === 'Runtime.exceptionThrown') {
        const d = m.params.exceptionDetails;
        write({ t: new Date().toISOString(), kind: 'exception', text: (d.exception && (d.exception.description || d.exception.value)) || d.text, url: d.url, line: d.lineNumber });
      } else if (m.method === 'Log.entryAdded') {
        write({ t: new Date().toISOString(), kind: 'log.' + m.params.entry.level, text: m.params.entry.text, url: m.params.entry.url });
      } else if (m.method === 'Inspector.targetCrashed') {
        write({ t: new Date().toISOString(), kind: 'targetCrashed', text: 'renderer crashed' });
      }
    };
    write({ t: new Date().toISOString(), kind: 'watch-start', text: 'attached to ' + c.targetUrl });
    process.on('SIGTERM', () => process.exit(0));
    process.on('SIGINT', () => process.exit(0));
    setInterval(() => {}, 1 << 30);
    return;
  }

  const c = await connect(port);
  try {
    if (cmd === 'eval') {
      const snippet = SNIPPETS[a1];
      if (!snippet) throw new Error('unknown snippet: ' + a1);
      const value = await evaluate(c, snippet, a2);
      console.log(JSON.stringify({ ok: true, value }));
    } else if (cmd === 'shot') {
      await c.send('Page.bringToFront').catch(() => {});
      const r = await c.send('Page.captureScreenshot', { format: 'png', fromSurface: true, captureBeyondViewport: false });
      fs.writeFileSync(a1, Buffer.from(r.data, 'base64'));
      console.log(JSON.stringify({ ok: true, file: a1, bytes: fs.statSync(a1).size }));
    } else if (cmd === 'mouse' || cmd === 'click') {
      const fx = Number(a2 || 0.5), fy = Number(a3 || 0.5);
      const rect = await evaluate(c, SNIPPETS.rect, a1);
      if (!rect) throw new Error('missing element ' + a1);
      const x = Math.round(rect.x + rect.w * fx), y = Math.round(rect.y + rect.h * fy);
      await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, buttons: 0 });
      if (cmd === 'click') {
        await c.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
        await new Promise(r => setTimeout(r, 60));
        await c.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
      }
      console.log(JSON.stringify({ ok: true, x, y, rect }));
    } else if (cmd === 'key') {
      const codes = String(a1).split(',');
      const sent = [];
      for (const code of codes) {
        const k = KEYMAP[code] || { key: code, vk: 0 };
        await c.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', code, key: k.key, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk });
        if (k.text) await c.send('Input.dispatchKeyEvent', { type: 'char', code, key: k.key, text: k.text, unmodifiedText: k.text, windowsVirtualKeyCode: k.vk });
        await c.send('Input.dispatchKeyEvent', { type: 'keyUp', code, key: k.key, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk });
        sent.push(code);
      }
      console.log(JSON.stringify({ ok: true, sent }));
    } else {
      throw new Error('unknown command: ' + cmd);
    }
  } finally {
    try { c.ws.close(); } catch (e) {}
  }
}

main().then(() => process.exit(0)).catch(e => {
  console.log(JSON.stringify({ ok: false, error: String(e && e.message ? e.message : e) }));
  process.exit(1);
});
