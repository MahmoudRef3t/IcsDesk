#!/usr/bin/env node
/*
 * Ics Desk measurement client.
 * Talks Chrome DevTools Protocol to a running app instance (launched with
 * --remote-debugging-port) and reports what the WebRTC session is doing:
 * frame rate, resolution, bitrate, round-trip time, codec and the reason the
 * encoder is holding back.
 *
 *   node test/measure.js <port> state
 *   node test/measure.js <port> connect <peerId>
 *   node test/measure.js <port> sample <waitSeconds> <sampleSeconds> [intervalMs]
 *
 * Prints one JSON object on stdout.
 */
const http = require('http');
const path = require('path');

let WebSocket;
try {
  WebSocket = require(path.join(__dirname, '..', 'server', 'node_modules', 'ws'));
} catch (e) {
  WebSocket = require('ws');
}

function getJson(port, p) {
  return new Promise((res, rej) => {
    const r = http.get({ host: '127.0.0.1', port, path: p, timeout: 5000 }, s => {
      let b = '';
      s.on('data', d => (b += d));
      s.on('end', () => {
        try { res(JSON.parse(b)); } catch (e) { rej(e); }
      });
    });
    r.on('error', rej);
    r.on('timeout', () => r.destroy(new Error('timeout')));
  });
}

async function pickTarget(port) {
  const list = await getJson(port, '/json/list');
  const pages = list.filter(x => x.type === 'page');
  const t = pages.find(x => /index\.html/.test(x.url || '')) || pages[0] || list[0];
  if (!t) throw new Error('no debuggable target on port ' + port);
  return t;
}

function connect(wsUrl) {
  return new Promise((res, rej) => {
    const ws = new WebSocket(wsUrl, { perMessageDeflate: false, maxPayload: 64 * 1024 * 1024 });
    let seq = 0;
    const pending = new Map();
    ws.on('open', () => res({ ws, call }));
    ws.on('error', rej);
    ws.on('message', raw => {
      let m;
      try { m = JSON.parse(raw); } catch (e) { return; }
      if (m.id && pending.has(m.id)) {
        const p = pending.get(m.id);
        pending.delete(m.id);
        clearTimeout(p.t);
        if (m.error) p.rej(new Error(m.error.message));
        else p.res(m.result);
      }
    });
    function call(method, params) {
      const id = ++seq;
      return new Promise((res2, rej2) => {
        const t = setTimeout(() => { pending.delete(id); rej2(new Error('cdp timeout ' + method)); }, 25000);
        pending.set(id, { res: res2, rej: rej2, t });
        ws.send(JSON.stringify({ id, method, params: params || {} }));
      });
    }
  });
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

const EXPR_STATE = `(() => {
  const S_ = (typeof S !== 'undefined') ? S : null;
  if (!S_) return { error: 'no app state' };
  const pc = S_.pc;
  return {
    connectionState: pc ? pc.connectionState : null,
    role: S_.role || null,
    mode: S_.mode || null,
    peerId: S_.peerId || null,
    statsText: (document.querySelector('#stats') || {}).textContent || ''
  };
})()`;

const EXPR_CONNECT = `(() => {
  const el = document.querySelector('#peer');
  el.value = ARG;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  document.querySelector('#connect').click();
  return el.value;
})()`;

/* One sample: everything the encoder and the network report. */
const EXPR_SAMPLE = `(async () => {
  const S_ = (typeof S !== 'undefined') ? S : null;
  if (!S_ || !S_.pc) return { error: 'no peer connection' };
  const pc = S_.pc;
  const out = { t: Date.now(), state: pc.connectionState };
  const codecs = {};
  const st = await pc.getStats();
  st.forEach(r => {
    if (r.type === 'codec') codecs[r.id] = r.mimeType;
  });
  st.forEach(r => {
    if (r.type === 'inbound-rtp' && r.kind === 'video') {
      out.in = {
        fps: r.framesPerSecond, w: r.frameWidth, h: r.frameHeight,
        bytes: r.bytesReceived, frames: r.framesDecoded,
        lost: r.packetsLost, jitter: r.jitter,
        codec: codecs[r.codecId] || null
      };
    }
    if (r.type === 'outbound-rtp' && r.kind === 'video') {
      out.out = {
        fps: r.framesPerSecond, w: r.frameWidth, h: r.frameHeight,
        bytes: r.bytesSent, frames: r.framesEncoded,
        qlim: r.qualityLimitationReason, targetBitrate: r.targetBitrate,
        codec: codecs[r.codecId] || null
      };
    }
    if (r.type === 'remote-inbound-rtp' && r.kind === 'video') {
      out.remote = { rtt: r.roundTripTime, lost: r.packetsLost, jitter: r.jitter };
    }
    if (r.type === 'candidate-pair' && r.state === 'succeeded' && r.nominated) {
      out.pair = { rtt: r.currentRoundTripTime, sent: r.bytesSent, recv: r.bytesReceived };
    }
  });
  const v = document.querySelector('#screen');
  if (v) out.videoEl = { w: v.videoWidth, h: v.videoHeight, paused: v.paused };
  return out;
})()`;

function median(a) {
  const b = a.filter(x => typeof x === 'number' && !isNaN(x)).sort((x, y) => x - y);
  if (!b.length) return null;
  const m = Math.floor(b.length / 2);
  return b.length % 2 ? b[m] : Math.round(((b[m - 1] + b[m]) / 2) * 100) / 100;
}
function sum(a) { return a.reduce((x, y) => x + (typeof y === 'number' ? y : 0), 0); }

async function evaluate(call, expr) {
  const r = await call('Runtime.evaluate', {
    expression: expr, awaitPromise: true, returnByValue: true, userGesture: true
  });
  if (r && r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 400));
  return r && r.result ? r.result.value : undefined;
}

async function main() {
  const [portArg, cmd, ...rest] = process.argv.slice(2);
  const port = Number(portArg);
  const target = await pickTarget(port);
  const { ws, call } = await connect(target.webSocketDebuggerUrl);

  try {
    if (cmd === 'state') {
      console.log(JSON.stringify(await evaluate(call, EXPR_STATE)));
      return;
    }

    if (cmd === 'connect') {
      const peer = String(rest[0] || '').replace(/\D/g, '');
      const v = await evaluate(call, EXPR_CONNECT.replace('ARG', JSON.stringify(peer)));
      await sleep(500);
      console.log(JSON.stringify({ peer, field: v, state: await evaluate(call, EXPR_STATE) }));
      return;
    }

    if (cmd === 'sample') {
      const waitSec = Number(rest[0] || 90);
      const durSec = Number(rest[1] || 45);
      const intervalMs = Number(rest[2] || 2000);

      const t0 = Date.now();
      let connected = false;
      while (Date.now() - t0 < waitSec * 1000) {
        const s = await evaluate(call, EXPR_STATE);
        if (s && s.connectionState === 'connected') { connected = true; break; }
        await sleep(1000);
      }
      const waitMs = Date.now() - t0;
      if (!connected) {
        console.log(JSON.stringify({ connected: false, waitedMs: waitMs, state: await evaluate(call, EXPR_STATE) }));
        return;
      }

      // Take the picture while the session is certainly alive: right after it
      // connects, before the sampling window. Nothing here depends on the
      // window compositor, so it cannot come back empty like a window capture.
      const earlyPath = rest[3] || '';
      if (earlyPath) {
        try {
          const dataUrl = await evaluate(call, `(() => {
            const v = document.querySelector('#screen');
            if (!v || !v.videoWidth) return '';
            const c = document.createElement('canvas');
            c.width = v.videoWidth; c.height = v.videoHeight;
            c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
            return c.toDataURL('image/png');
          })()`);
          const b = String(dataUrl || '').split(',')[1] || '';
          if (b) {
            require('fs').writeFileSync(earlyPath, Buffer.from(b, 'base64'));
            for (let i = 0; i < b.length; i += 3000) {
              process.stdout.write('SHOTCHUNK:' + b.slice(i, i + 3000) + '\n');
            }
            console.log(JSON.stringify({ earlyFrame: true, bytes: Buffer.from(b, 'base64').length, file: earlyPath }));
          } else {
            console.log(JSON.stringify({ earlyFrame: false, reason: 'video element had no frame yet' }));
          }
        } catch (e) {
          console.log(JSON.stringify({ earlyFrame: false, reason: String(e && e.message || e) }));
        }
      }

      // let the pipeline settle before measuring
      await sleep(3000);
      const samples = [];
      const start = Date.now();
      while (Date.now() - start < durSec * 1000) {
        try { samples.push(await evaluate(call, EXPR_SAMPLE)); } catch (e) { samples.push({ error: String(e.message || e) }); }
        await sleep(intervalMs);
      }
      const elapsed = (Date.now() - start) / 1000;

      const good = samples.filter(s => s && !s.error);
      const first = good[0] || {};
      const last = good[good.length - 1] || {};
      const netBytes = (side) => {
        const a = first[side] ? first[side].bytes : null;
        const b = last[side] ? last[side].bytes : null;
        if (a == null || b == null) return null;
        return b - a;
      };
      const inBytes = netBytes('in');
      const outBytes = netBytes('out');
      const summary = {
        connected: true,
        waitedMs: waitMs,
        elapsedSec: Math.round(elapsed * 10) / 10,
        samples: good.length,
        resolution: last.in ? last.in.w + 'x' + last.in.h : (last.out ? last.out.w + 'x' + last.out.h : null),
        videoEl: last.videoEl || null,
        fpsInMedian: median(good.map(s => s.in && s.in.fps)),
        fpsOutMedian: median(good.map(s => s.out && s.out.fps)),
        mbpsIn: inBytes == null ? null : Math.round((inBytes * 8 / elapsed / 1e6) * 100) / 100,
        mbpsOut: outBytes == null ? null : Math.round((outBytes * 8 / elapsed / 1e6) * 100) / 100,
        rttMsMedian: median(good.map(s => (s.pair && s.pair.rtt != null) ? s.pair.rtt * 1000 : (s.remote ? s.remote.rtt * 1000 : null))),
        packetsLost: sum(good.map(s => s.in ? s.in.lost : 0)),
        codec: (last.out && last.out.codec) || (last.in && last.in.codec) || null,
        targetBitrateKbps: last.out && last.out.targetBitrate ? Math.round(last.out.targetBitrate / 1000) : null,
        qualityLimitation: good.map(s => s.out && s.out.qlim).filter(Boolean).reduce((acc, k) => { acc[k] = (acc[k] || 0) + 1; return acc; }, {}),
        framesDecoded: last.in ? last.in.frames : null
      };
      console.log(JSON.stringify({ summary, lastSample: last }));
      return;
    }


    if (cmd === 'eval-approve') {
      const r = await evaluate(call, '(() => { const b = document.querySelector("#approve"); const n = document.querySelector("#apName"); const i = document.querySelector("#apId"); return { visible: !!b && !b.classList.contains("hidden"), name: n ? n.textContent : null, id: i ? i.textContent : null }; })()');
      console.log(JSON.stringify(r));
      return;
    }

    if (cmd === 'click') {
      const sel = String(rest[0] || '');
      const r = await evaluate(call, '(() => { const el = document.querySelector(' + JSON.stringify(sel) + '); if (!el) return "missing"; el.click(); return "clicked"; })()');
      console.log(JSON.stringify({ selector: sel, result: r, state: await evaluate(call, EXPR_STATE) }));
      return;
    }

    if (cmd === 'frame') {
      // The remote screen as the controller actually sees it: draw the <video>
      // element into a canvas and hand back the pixels. Independent of window
      // compositing, so it cannot come back empty the way a window capture can.
      const dataUrl = await evaluate(call, `(() => {
        const v = document.querySelector('#screen');
        if (!v || !v.videoWidth) return '';
        const c = document.createElement('canvas');
        c.width = v.videoWidth; c.height = v.videoHeight;
        c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
        return c.toDataURL('image/png');
      })()`);
      const b64 = String(dataUrl || '').split(',')[1] || '';
      if (b64 && rest[0]) { try { require('fs').writeFileSync(rest[0], Buffer.from(b64, 'base64')); } catch (e) {} }
      for (let i = 0; i < b64.length; i += 3000) {
        process.stdout.write('SHOTCHUNK:' + b64.slice(i, i + 3000) + '\n');
      }
      console.log(JSON.stringify({ frame: true, bytes: b64 ? Buffer.from(b64, 'base64').length : 0, file: rest[0] || null }));
      return;
    }

    if (cmd === 'shot') {
      // Capture the app window itself, so the log carries a real picture of the session.
      let b64 = '', err = null;
      try {
        await call('Page.enable', {});
        try {
          const r = await call('Page.captureScreenshot', { format: 'png', fromSurface: true });
          b64 = (r && r.data) || '';
        } catch (e1) {
          err = 'png failed: ' + (e1 && e1.message);
          const r2 = await call('Page.captureScreenshot', { format: 'jpeg', quality: 70 });
          b64 = (r2 && r2.data) || '';
        }
      } catch (e) { err = String(e && e.message || e); }
      if (b64 && rest[0]) {
        try { require('fs').writeFileSync(rest[0], Buffer.from(b64, 'base64')); } catch (e) {}
      }
      const chunk = 3000;
      for (let i = 0; i < b64.length; i += chunk) {
        process.stdout.write('SHOTCHUNK:' + b64.slice(i, i + chunk) + '\n');
      }
      console.log(JSON.stringify({ shot: true, b64length: b64.length, bytes: b64 ? Buffer.from(b64, 'base64').length : 0, file: rest[0] || null, error: err }));
      return;
    }

    console.log(JSON.stringify({ error: 'unknown command ' + cmd }));
  } finally {
    try { ws.close(); } catch (e) {}
  }
}

main().catch(e => { console.log(JSON.stringify({ error: String(e && e.message || e) })); process.exit(1); });
