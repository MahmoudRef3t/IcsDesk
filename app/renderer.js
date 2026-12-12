const $ = s => document.querySelector(s);
const LS = localStorage;
const CHUNK = 16 * 1024;
const MAX_FILE = 500 * 1024 * 1024;
const RECONNECT_GIVE_UP_MS = 25000;

const S = {
  dev: null,                       // { id, secret, name, server, ice, contacts, theme, last }
  ws: null, wsReady: false, wsTry: 0, wsTimer: 0, beat: 0, lastPong: 0,
  pc: null, stream: null, role: null, peerId: null, peerName: '', mode: 'control',
  dc: {}, ready: Promise.resolve(), sigChain: Promise.resolve(),
  live: false, t0: 0, tick: 0, discTimer: 0, giveUp: 0,
  // audio
  mic: null, micOn: false, spkMuted: false, sysTrack: null, sysOn: true, screenTrack: null, hostSetup: false
};

// ---------- helpers ----------
const fmtId = id => String(id || '').replace(/\D/g, '').slice(0, 9).replace(/(\d{3})(?=\d)/g, '$1 ');
const parseId = v => String(v || '').replace(/\D/g, '');
const hue = s => [...String(s)].reduce((a, c) => (a * 31 + c.charCodeAt(0)) % 360, 7);
const mmss = ms => { const s = Math.max(0, Math.floor(ms / 1000)); return String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0'); };
let toastTimer;
function toast(msg, kind) {
  const t = $('#toast');
  t.textContent = msg; t.className = 'toast' + (kind ? ' ' + kind : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add('hidden'), 3800);
}
function show(id) { for (const v of ['home', 'session']) $('#' + v).classList.toggle('hidden', v !== id); }
function el(tag, props = {}, ...kids) { const n = Object.assign(document.createElement(tag), props); kids.forEach(k => n.append(k)); return n; }
const icon = name => { const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); s.setAttribute('class', 'ic'); const u = document.createElementNS('http://www.w3.org/2000/svg', 'use'); u.setAttribute('href', '#i-' + name); s.append(u); return s; };
const setIcon = (btn, name) => btn.querySelector('use').setAttribute('href', '#i-' + name);
const persist = patch => { Object.assign(S.dev, patch); return window.native.setStore(patch); };
window.addEventListener('error', e => console.error(e.error || e.message));
window.addEventListener('unhandledrejection', e => console.error(e.reason));
document.addEventListener('dragover', e => e.preventDefault());
document.addEventListener('drop', e => e.preventDefault());

// ---------- theme ----------
function applyTheme(t, save) {
  document.documentElement.dataset.theme = t; LS.setItem('theme', t);
  $('#themeUse').setAttribute('href', t === 'dark' ? '#i-sun' : '#i-moon');
  document.querySelectorAll('#themeSeg button').forEach(b => b.classList.toggle('on', b.dataset.t === t));
  if (save) persist({ theme: t });
}
$('#btnTheme').onclick = () => applyTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark', true);
document.querySelectorAll('#themeSeg button').forEach(b => b.onclick = () => applyTheme(b.dataset.t, true));

// ---------- settings ----------
function normServer(v) {
  v = String(v).trim().replace(/\/+$/, '');
  return /^https?:\/\//i.test(v) ? v : 'http://' + v;
}
// A loopback address means "a server on this same PC". It only works if one is
// actually running there, so it is never a silent default.
const isLoop = v => /^https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(:\d+)?\/?$/i.test(String(v || '').trim());
function toggleLocalRow() {
  const loop = isLoop(normServer($('#sSrv').value || S.dev.server));
  $('#sLocalRow').classList.toggle('hidden', !loop);
}
function openSettings() {
  $('#sName').value = S.dev.name; $('#sSrv').value = S.dev.server;
  $('#sLocal').checked = !!S.dev.localServer;
  toggleLocalRow();
  const abSrv = $('#abSrv'); if (abSrv) abSrv.textContent = S.dev.server || '';
  $('#sIce').value = S.dev.ice && S.dev.ice.length ? JSON.stringify(S.dev.ice) : '';
  applyTheme(document.documentElement.dataset.theme);
  $('#setDlg').showModal();
}
$('#btnSet').onclick = $('#offSet').onclick = openSettings;
$('#sSrv').addEventListener('input', toggleLocalRow);
$('#setForm').addEventListener('submit', e => {
  if (e.submitter && e.submitter.value !== 'ok') return;
  e.preventDefault();
  let ice = [];
  const raw = $('#sIce').value.trim();
  if (raw) { try { ice = JSON.parse(raw); if (!Array.isArray(ice)) throw 0; } catch { return toast('صيغة خوادم TURN غير صحيحة', 'err'); } }
  const name = $('#sName').value.trim().slice(0, 30) || S.dev.name;
  const server = normServer($('#sSrv').value || S.dev.server);
  // Refuse a loopback address unless the person ticked that they run a server on
  // this PC. Silently saving one is what left a machine dialling itself.
  if (isLoop(server) && !$('#sLocal').checked) {
    return toast('العنوان ده محلي (localhost)، يعني سيرفر جوّه الجهاز ده. لو مش بتشغّل سيرفر محلي، رجّع عنوان السيرفر الجاهز.', 'err');
  }
  const reconnect = name !== S.dev.name || server !== S.dev.server;
  persist({ name, server, ice, localServer: isLoop(server) && $('#sLocal').checked });
  $('#devName').textContent = name;
  $('#setDlg').close();
  if (reconnect) { const old = S.ws; S.ws = null; if (old) old.close(); clearTimeout(S.wsTimer); S.wsTry = 0; setNet(false); connectWS(); }
  toast('تم حفظ الإعدادات');
});

// ---------- contacts (stored on this device) ----------
function renderContacts() {
  const ul = $('#contacts'); ul.replaceChildren();
  const list = S.dev.contacts || [];
  $('#noC').classList.toggle('hidden', list.length > 0);
  for (const c of list) {
    const av = el('span', { className: 'av', textContent: [...c.name][0] || '?' });
    av.style.setProperty('--h', hue(c.id));
    const tile = el('button', { className: 'tile' }, av,
      el('span', { className: 'txt' }, el('span', { className: 'nm', textContent: c.name }), el('span', { className: 'id', textContent: fmtId(c.id) })));
    tile.onclick = () => { $('#peer').value = fmtId(c.id); connect(); };
    const x = el('button', { className: 'x', title: 'حذف', ariaLabel: 'حذف' }, icon('x'));
    x.onclick = () => { persist({ contacts: S.dev.contacts.filter(k => k.id !== c.id) }); renderContacts(); };
    ul.append(el('li', {}, tile, x));
  }
}
$('#addC').onclick = () => { $('#cName').value = ''; $('#cId').value = ''; $('#addDlg').showModal(); $('#cName').focus(); };
$('#cId').oninput = e => e.target.value = fmtId(e.target.value);
$('#addForm').addEventListener('submit', e => {
  if (e.submitter && e.submitter.value !== 'ok') return;
  const name = $('#cName').value.trim().slice(0, 30), id = parseId($('#cId').value);
  if (!name || !/^[1-9]\d{8}$/.test(id)) { e.preventDefault(); return toast('أدخل اسماً ومعرّفاً من 9 أرقام', 'err'); }
  persist({ contacts: S.dev.contacts.filter(k => k.id !== id).concat({ name, id }) });
  renderContacts();
});
$('#copyId').onclick = () => {
  navigator.clipboard.writeText(S.dev.id).then(() => {
    const b = $('#copyId'); b.classList.add('ok'); setIcon(b, 'check'); b.querySelector('span').textContent = 'تم النسخ';
    setTimeout(() => { b.classList.remove('ok'); setIcon(b, 'copy'); b.querySelector('span').textContent = 'نسخ المعرّف'; }, 1600);
  });
};
$('#peer').oninput = e => e.target.value = fmtId(e.target.value);
$('#peer').addEventListener('keydown', e => { if (e.key === 'Enter') connect(); });
$('#connect').onclick = connect;

// ---------- signaling socket (hello handshake, auto-reconnect, heartbeat) ----------
const send = m => { if (S.ws && S.wsReady && S.ws.readyState === 1) { S.ws.send(JSON.stringify(m)); return true; } return false; };
function setNet(on) {
  S.wsReady = on;
  $('#net').classList.toggle('on', on);
  $('#netTxt').textContent = on ? 'متصل بالخادم' : 'غير متصل';
  $('#offline').classList.toggle('hidden', on);
}
function connectWS() {
  clearTimeout(S.wsTimer);
  let url;
  try { url = S.dev.server.replace(/^http/i, 'ws') + '/ws'; new URL(url); }
  catch { setNet(false); return; }
  const ws = new WebSocket(url);
  S.ws = ws;
  ws.onopen = () => ws.send(JSON.stringify({ type: 'hello', id: S.dev.id, secret: S.dev.secret, name: S.dev.name }));
  ws.onclose = ev => {
    if (S.ws !== ws) return;
    clearInterval(S.beat); setNet(false);
    if (ev.code === 4002) return toast('تم فتح هذا المعرّف على تطبيق آخر', 'err');
    if (S.peerId && !S.role) { S.peerId = null; showConn(false); }
    S.wsTimer = setTimeout(connectWS, Math.min(15000, 1000 * 2 ** S.wsTry++));
  };
  ws.onmessage = async e => {
    let m; try { m = JSON.parse(e.data); } catch { return; }
    if (m.type === 'ready') {
      S.wsTry = 0; S.lastPong = Date.now(); setNet(true);
      clearInterval(S.beat);
      S.beat = setInterval(() => {
        if (ws.readyState !== 1) return;
        if (Date.now() - S.lastPong > 25000) return ws.close();
        ws.send('{"type":"ping"}');
      }, 10000);
      return;
    }
    if (m.type === 'hello-fail') {          // extremely rare ID collision: take a fresh identity
      S.dev = await window.native.resetIdentity();
      $('#myId').textContent = fmtId(S.dev.id);
      return;
    }
    if (m.type === 'pong') { S.lastPong = Date.now(); return; }
    /* Refused before registration: the server answers {type:'error', code:4004} when its
       rate limiter turns this device away, then closes. That close frame does not always
       survive the host's proxy, so without this the socket would sit dead and the app
       would look connected forever. Say why, drop the socket ourselves, retry on backoff. */
    if (m.type === 'error' && !S.wsReady) {
      if (!S.wsTry) toast(m.message || 'تعذّر الاتصال بالخادم', 'err');
      if (S.ws === ws) S.ws = null;          // so onclose does not schedule a second retry
      clearTimeout(S.wsTimer); clearInterval(S.beat); setNet(false);
      try { ws.close(); } catch { }
      S.wsTimer = setTimeout(connectWS, Math.min(15000, 1000 * 2 ** S.wsTry++));
      return;
    }
    if (S.wsReady) onMsg(m);
  };
}

// ---------- connecting overlay ----------
let reqTimer;
function setStep(n) {
  document.querySelectorAll('.steps li').forEach(li => { const s = +li.dataset.s; li.className = s < n ? 'done' : s === n ? 'active' : ''; });
}
function showConn(on, id) {
  $('#conn').classList.toggle('hidden', !on);
  clearTimeout(reqTimer);
  if (!on) return;
  $('#connPeer').textContent = fmtId(id); setStep(2);
  reqTimer = setTimeout(() => { if (S.peerId && !S.role) { S.peerId = null; showConn(false); toast('لم يصل رد من الجهاز', 'err'); } }, 90000);
}
$('#connCancel').onclick = () => { S.peerId = null; showConn(false); };
function connect() {
  const id = parseId($('#peer').value);
  if (id.length !== 9) return toast('المعرّف يتكوّن من 9 أرقام', 'err');
  if (id === S.dev.id) return toast('لا يمكنك الاتصال بجهازك نفسه', 'err');
  if (S.peerId) return;
  if (!send({ type: 'request', to: id })) return toast('لا يوجد اتصال بالخادم حالياً', 'err');
  persist({ last: id }); S.peerId = id; showConn(true, id);
}

async function onMsg(m) {
  switch (m.type) {
    case 'incoming': {
      if (S.peerId) return send({ type: 'answer-request', to: m.from, accept: false });
      S.peerId = m.from;
      const mode = await window.native.confirmIncoming({ name: m.name, id: fmtId(m.from) });
      if (!mode) { S.peerId = null; return send({ type: 'answer-request', to: m.from, accept: false }); }
      S.role = 'host'; S.mode = mode; S.peerName = m.name;
      S.ready = startHost();
      send({ type: 'answer-request', to: m.from, accept: true, mode });
      break;
    }
    case 'request-result':
      if (S.peerId !== m.from) { if (m.accept) send({ type: 'end', to: m.from }); return; }
      showConn(false);
      if (!m.accept) { S.peerId = null; return toast('تم رفض الاتصال', 'err'); }
      S.role = 'controller'; S.mode = m.mode; S.peerName = m.name;
      await startController();
      break;
    case 'signal':
      S.sigChain = S.sigChain.then(() => handleSignal(m.data)).catch(console.error);
      break;
    case 'ended':
      if (S.peerId) { toast('أنهى الطرف الآخر الجلسة'); endSession(false); }
      break;
    case 'error':
      S.peerId = null; showConn(false); toast(m.message, 'err');
      break;
  }
}

// ---------- WebRTC ----------
function iceServers() {
  const base = [{ urls: 'stun:stun.l.google.com:19302' }, { urls: 'stun:stun1.l.google.com:19302' }];
  const own = Array.isArray(S.dev.ice) ? S.dev.ice : [];
  const fromServer = Array.isArray(S.serverIce) ? S.serverIce : [];
  return base.concat(own, fromServer);
}

// TURN credentials are not shipped in the app any more: the signaling server
// hands them out at /ice from its own environment. They are kept in memory only,
// so a rotated credential is never left behind in the device store.
async function loadServerIce() {
  try {
    const base = String(S.dev.server || '').replace(/\/+$/, '');
    if (!base) return;
    const res = await fetch(base + '/ice', { cache: 'no-store' });
    if (!res.ok) return;
    const list = await res.json();
    if (!Array.isArray(list)) return;
    const known = new Set([].concat(Array.isArray(S.dev.ice) ? S.dev.ice : [], S.serverIce || []).map(x => x && x.urls));
    S.serverIce = list.filter(x => x && x.urls && !known.has(x.urls));
  } catch (e) { console.error('ice list unavailable', e && e.message); }
}
function makePC() {
  const pc = new RTCPeerConnection({ iceServers: iceServers() });
  S.pc = pc;
  pc.onicecandidate = e => e.candidate && send({ type: 'signal', to: S.peerId, data: { candidate: e.candidate } });
  pc.onconnectionstatechange = () => {
    if (pc !== S.pc) return;
    const st = pc.connectionState;
    if (st === 'connected') onLive();
    else if (st === 'disconnected' || st === 'failed') onDrop(st);
  };
  return pc;
}
function onLive() {
  clearTimeout(S.discTimer); clearTimeout(S.giveUp); S.giveUp = 0;
  $('#reconn').classList.add('hidden'); $('#wait').classList.add('hidden');
  if (S.live) return;
  S.live = true; S.t0 = Date.now();
  window.native.keepAwake(S.role === 'host');
  S.tick = setInterval(statsTick, 1000);
  pokeBar();
  if (S.role === 'host') {
    S.pc.getSenders().forEach(s => {
      if (!s.track || s.track.kind !== 'video') return;
      const p = s.getParameters();
      if (!p.encodings || !p.encodings.length) p.encodings = [{}];
      p.encodings[0].maxBitrate = 8e6;
      s.setParameters(p).catch(() => {});
    });
  } else {
    S.pc.getReceivers().forEach(r => { try { r.jitterBufferTarget = 0; } catch {} });
  }
}
function onDrop(state) {
  if (!S.role) return;
  $('#reconn').classList.remove('hidden');
  clearTimeout(S.discTimer);
  if (S.role === 'controller') S.discTimer = setTimeout(restartIce, state === 'failed' ? 0 : 3000);
  if (!S.giveUp) S.giveUp = setTimeout(() => {
    if (S.pc && S.pc.connectionState !== 'connected') { toast('تعذّرت إعادة الاتصال', 'err'); endSession(true); }
  }, RECONNECT_GIVE_UP_MS);
}
async function restartIce() {
  const pc = S.pc;
  if (!pc || S.role !== 'controller' || pc.connectionState === 'connected') return;
  try {
    pc.restartIce();
    await pc.setLocalDescription(await pc.createOffer({ iceRestart: true }));
    send({ type: 'signal', to: S.peerId, data: { sdp: pc.localDescription } });
  } catch (e) { console.error(e); }
}

// Transceiver order is fixed:  0 = screen video   1 = voice (both ways)   2 = host system audio
async function startController() {
  openSession();
  S.ready = Promise.resolve();
  const pc = makePC();
  pc.ontrack = e => {
    const idx = pc.getTransceivers().indexOf(e.transceiver);
    const ms = new MediaStream([e.track]);
    if (e.track.kind === 'video') { $('#screen').srcObject = ms; $('#screen').play().catch(() => {}); }
    else { const a = idx === 1 ? $('#aVoice') : $('#aSys'); a.srcObject = ms; a.muted = S.spkMuted; a.play().catch(() => {}); }
  };
  S.dc.control = pc.createDataChannel('control');
  S.dc.move = pc.createDataChannel('move', { ordered: false, maxRetransmits: 0 });
  S.dc.chat = pc.createDataChannel('chat');
  S.dc.file = pc.createDataChannel('file');
  if (S.mode === 'control') setupClipboard(pc.createDataChannel('desk-clipboard-v1'));
  bindChat(S.dc.chat); bindFile(S.dc.file);
  const vidTr = pc.addTransceiver('video', { direction: 'recvonly' });
  // Prefer H.264 for the screen stream: on Windows it can be hardware encoded,
  // which usually buys frames and CPU over software VP8. Everything else stays
  // in the list as a fallback, so a peer without H.264 still connects.
  try {
    const caps = RTCRtpSender.getCapabilities('video');
    if (caps && caps.codecs && vidTr.setCodecPreferences) {
      const h264 = caps.codecs.filter(c => /H264/i.test(c.mimeType));
      const rest = caps.codecs.filter(c => !/H264/i.test(c.mimeType));
      if (h264.length) vidTr.setCodecPreferences([...h264, ...rest]);
    }
  } catch {}
  pc.addTransceiver('audio', { direction: 'sendrecv' });
  pc.addTransceiver('audio', { direction: 'recvonly' });
  await pc.setLocalDescription(await pc.createOffer());
  send({ type: 'signal', to: S.peerId, data: { sdp: pc.localDescription } });
}

async function startHost() {
  openSession();
  try {
    const pc = makePC();
    pc.ontrack = e => {                       // controller's voice
      if (pc.getTransceivers().indexOf(e.transceiver) !== 1) return;
      const a = $('#aVoice'); a.srcObject = new MediaStream([e.track]); a.muted = S.spkMuted; a.play().catch(() => {});
    };
    pc.ondatachannel = e => {
      const dc = e.channel; S.dc[dc.label] = dc;
      if (dc.label === 'control' || dc.label === 'move')
        dc.onmessage = ev => { if (S.mode === 'control') { try { window.native.input(JSON.parse(ev.data)); } catch {} } };
      if (dc.label === 'chat') bindChat(dc);
      if (dc.label === 'file') bindFile(dc);
      if (dc.label === 'desk-clipboard-v1' && S.mode === 'control') setupClipboard(dc);
    };
    const video = { frameRate: 30, width: { max: 1920 }, height: { max: 1080 } };
    let stream;
    try { stream = await navigator.mediaDevices.getDisplayMedia({ video, audio: true }); }
    catch { stream = await navigator.mediaDevices.getDisplayMedia({ video, audio: false }); }
    S.stream = stream;
    S.screenTrack = stream.getVideoTracks()[0];
    S.screenTrack.contentHint = 'detail';
    S.screenTrack.onended = () => endSession(true);
    S.sysTrack = stream.getAudioTracks()[0] || null;
    S.sysOn = true; updateAudioUI();
    if (S.sysTrack) $('#hostTxt').textContent += ' صوت جهازك يصل إليه أيضاً، ويمكنك إيقافه من الشريط العلوي.';
  } catch (e) { console.error(e); toast('تعذّر التقاط الشاشة', 'err'); endSession(true); }
}

async function handleSignal(d) {
  await S.ready;
  const pc = S.pc;
  if (!pc || !d) return;
  if (d.sdp) {
    await pc.setRemoteDescription(d.sdp);
    if (d.sdp.type === 'offer') {
      if (S.role === 'host' && !S.hostSetup) {
        S.hostSetup = true;
        const tr = pc.getTransceivers();
        tr[0].direction = 'sendonly'; await tr[0].sender.replaceTrack(S.screenTrack);
        tr[1].direction = 'sendrecv';
        if (tr[2]) { tr[2].direction = 'sendonly'; if (S.sysTrack) await tr[2].sender.replaceTrack(S.sysTrack); }
      }
      await pc.setLocalDescription(await pc.createAnswer());
      send({ type: 'signal', to: S.peerId, data: { sdp: pc.localDescription } });
    }
  } else if (d.candidate) { try { await pc.addIceCandidate(d.candidate); } catch {} }
}

// ---------- audio controls ----------
const voiceSender = () => { const t = S.pc && S.pc.getTransceivers()[1]; return t ? t.sender : null; };
async function setMic(on) {
  const sender = voiceSender();
  if (!sender) return toast('الاتصال غير جاهز بعد', 'err');
  if (on) {
    try {
      S.mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
      await sender.replaceTrack(S.mic.getAudioTracks()[0]);
    } catch { return toast('تعذّر الوصول إلى الميكروفون', 'err'); }
  } else {
    try { await sender.replaceTrack(null); } catch {}
    if (S.mic) S.mic.getTracks().forEach(t => t.stop());
    S.mic = null;
  }
  S.micOn = on; updateAudioUI();
}
function updateAudioUI() {
  const mic = $('#btnMic'), spk = $('#btnSpk'), sys = $('#btnSys');
  mic.classList.toggle('on', S.micOn); mic.classList.toggle('off', !S.micOn);
  setIcon(mic, S.micOn ? 'mic' : 'mic-off'); mic.title = S.micOn ? 'الميكروفون: مفتوح (اضغط للكتم)' : 'الميكروفون: مغلق';
  spk.classList.toggle('off', S.spkMuted);
  setIcon(spk, S.spkMuted ? 'vol-off' : 'vol'); spk.title = S.spkMuted ? 'صوت الطرف الآخر: مكتوم' : 'كتم صوت الطرف الآخر';
  const showSys = S.role === 'host' && !!S.sysTrack;
  sys.classList.toggle('hidden', !showSys);
  sys.classList.toggle('on', S.sysOn); sys.classList.toggle('off', !S.sysOn);
  sys.title = S.sysOn ? 'مشاركة صوت جهازك: مفعّلة' : 'مشاركة صوت جهازك: متوقفة';
}
$('#btnMic').onclick = () => setMic(!S.micOn);
$('#btnSpk').onclick = () => { S.spkMuted = !S.spkMuted; $('#aVoice').muted = $('#aSys').muted = S.spkMuted; updateAudioUI(); };
$('#btnSys').onclick = () => { if (!S.sysTrack) return; S.sysOn = !S.sysOn; S.sysTrack.enabled = S.sysOn; updateAudioUI(); };

// ---------- stats (ping / fps / bitrate) ----------
let prevStat = null;
async function statsTick() {
  const pc = S.pc; if (!pc) return;
  $('#timer').textContent = $('#hostTimer').textContent = mmss(Date.now() - S.t0);
  let rtt = null, fps = null, bytes = 0;
  try {
    (await pc.getStats()).forEach(r => {
      if (r.type === 'candidate-pair' && r.state === 'succeeded' && r.currentRoundTripTime != null && (r.nominated || rtt === null)) rtt = r.currentRoundTripTime * 1000;
      if (r.kind === 'video' && r.type === 'inbound-rtp') { fps = r.framesPerSecond; bytes = r.bytesReceived; }
      if (r.kind === 'video' && r.type === 'outbound-rtp') { fps = r.framesPerSecond; bytes = r.bytesSent; }
    });
  } catch { return; }
  const now = performance.now();
  const mbps = prevStat ? (bytes - prevStat.b) * 8 / ((now - prevStat.t) / 1000) / 1e6 : null;
  prevStat = { b: bytes, t: now };
  const parts = [];
  if (rtt != null) parts.push(Math.round(rtt) + 'ms');
  if (fps != null) parts.push(Math.round(fps) + 'fps');
  if (mbps != null && mbps >= 0) parts.push(mbps.toFixed(1) + 'Mbps');
  $('#stats').textContent = parts.join(' · ') || '--';
  $('#qDot').className = 'dot ' + (rtt == null ? 'q-mid' : rtt < 90 ? 'q-good' : rtt < 220 ? 'q-mid' : 'q-bad');
}

// ---------- session UI ----------
let hideT;
function pokeBar() {
  const b = $('#bar'); b.classList.remove('hide'); clearTimeout(hideT);
  if (S.role === 'controller' && S.live && $('#panel').classList.contains('closed'))
    hideT = setTimeout(() => { if (!b.matches(':hover')) b.classList.add('hide'); }, 2800);
}
$('#session').addEventListener('mousemove', pokeBar);

function openSession() {
  show('session');
  const host = S.role === 'host';
  S.hostSetup = false; S.micOn = false; S.sysTrack = null; S.sysOn = true;
  $('#session').classList.toggle('host', host);
  $('#sPeer').textContent = S.peerName;
  const chip = $('#sMode');
  chip.textContent = S.mode === 'control' ? 'تحكم كامل' : 'مشاهدة فقط';
  chip.classList.toggle('view', S.mode !== 'control');
  $('#screen').classList.toggle('hidden', host);
  $('#btnFs').classList.toggle('hidden', host);
  $('#hostNote').classList.toggle('hidden', !host);
  $('#hostTxt').textContent = S.mode === 'control'
    ? `${S.peerName} يرى شاشتك ويتحكم بالماوس ولوحة المفاتيح.`
    : `${S.peerName} يرى شاشتك فقط ولا يستطيع التحكم بها.`;
  $('#wait').classList.toggle('hidden', host);
  $('#timer').textContent = $('#hostTimer').textContent = '00:00';
  $('#stats').textContent = '--'; $('#qDot').className = 'dot q-mid';
  $('#msgs').replaceChildren(); $('#xfers').replaceChildren();
  $('#panel').classList.add('closed'); $('#badge').classList.add('hidden');
  updateAudioUI(); prevStat = null; pokeBar();
}
/* Clipboard values are held only in memory and applied by a local button press. */
let clipboardLink = null;
let incomingClipboard = null;
function paintClipboard() {
  const ready = !!clipboardLink && clipboardLink.ready();
  $('#clipOpen').hidden = !ready;
  $('#clipOpen').classList.toggle('hidden', !ready);
  $('#clipSend').disabled = !ready;
  $('#clipCopy').disabled = !ready || incomingClipboard === null;
}
function setupClipboard(channel) {
  const pc = S.pc;
  if (clipboardLink && S.dc.clipboard === channel) return;
  if (S.dc.clipboard) { try { S.dc.clipboard.close(); } catch {} }
  incomingClipboard = null;
  S.dc.clipboard = channel;
  clipboardLink = bindDeskClipboard({
    channel,
    isAllowed: () => S.pc === pc && S.dc.clipboard === channel && !!S.role && S.mode === 'control',
    refresh: paintClipboard,
    receive: text => {
      incomingClipboard = text;
      $('#clipStatus').textContent = "وصل نص من الطرف الآخر. انسخه لاستخدامه على هذا الجهاز.";
      $('#clipOpen').classList.add('primary');
      paintClipboard();
    }
  });
  paintClipboard();
}
function clearClipboard() {
  clipboardLink = null;
  incomingClipboard = null;
  $('#clipOpen').classList.remove('primary');
  $('#clipStatus').textContent = "مشاركة النص عند الطلب فقط.";
  if ($('#clipDialog').open) $('#clipDialog').close();
  paintClipboard();
}
$('#clipOpen').onclick = () => { if (!$('#clipDialog').open) $('#clipDialog').showModal(); };
$('#clipSend').onclick = async () => {
  const link = clipboardLink;
  if (!link || !link.ready()) return;
  let text;
  try { text = await window.native.readClipboard(); } catch {}
  if (clipboardLink !== link || !link.ready()) return;
  if (!text) return toast("انسخ نصاً أولاً، ثم جرّب مرة أخرى.", 'err');
  if (!link.withinLimit(text)) return toast("حجم النص يتجاوز 8 كيلوبايت.", 'err');
  if (!link.sendText(text)) return toast("تعذّر إرسال النص. جرّب مرة أخرى.", 'err');
  toast("تم إرسال النص");
};
$('#clipCopy').onclick = async () => {
  const link = clipboardLink, text = incomingClipboard;
  if (!link || !link.ready() || text === null) return;
  let ok = false;
  try { ok = await window.native.writeClipboard(text); } catch {}
  if (clipboardLink !== link) return;
  if (!ok) return toast("تعذّر نسخ النص", 'err');
  if (incomingClipboard === text) {
    incomingClipboard = null;
    $('#clipOpen').classList.remove('primary');
    $('#clipStatus').textContent = "مشاركة النص عند الطلب فقط.";
    paintClipboard();
  }
  toast("تم النسخ إلى الحافظة");
};

function endSession(notify) {
  clearClipboard();
  if (notify && S.peerId) send({ type: 'end', to: S.peerId });
  const wasActive = !!S.role;
  window.native.inputReset(); window.native.keepAwake(false);
  clearInterval(S.tick); clearTimeout(S.discTimer); clearTimeout(S.giveUp); clearTimeout(hideT);
  try { S.pc && S.pc.close(); } catch {}
  [S.stream, S.mic].forEach(st => st && st.getTracks().forEach(t => { t.onended = null; t.stop(); }));
  Object.assign(S, { pc: null, stream: null, mic: null, micOn: false, sysTrack: null, screenTrack: null, hostSetup: false, dc: {}, peerId: null, role: null, live: false, giveUp: 0, discTimer: 0, tick: 0 });
  S.ready = Promise.resolve(); S.sigChain = Promise.resolve();
  $('#screen').srcObject = null; $('#aVoice').srcObject = null; $('#aSys').srcObject = null;
  $('#reconn').classList.add('hidden');
  showConn(false);
  if (document.fullscreenElement) document.exitFullscreen();
  if (wasActive || !$('#session').classList.contains('hidden')) show('home');
}
$('#endBtn').onclick = $('#hostEnd').onclick = () => endSession(true);
window.native.onEmergency(() => { if (S.role) { endSession(true); toast('تم إنهاء الجلسة بالاختصار'); } });
// ---- incoming request: approve inside the app window ----
let apRid = null, apTick = null, apLeft = 60;
function apHide() { $('#approve').classList.add('hidden'); clearInterval(apTick); apTick = null; }
function apAnswer(mode) {
  if (apRid == null) return;
  const rid = apRid; apRid = null;
  apHide();
  window.native.answerApproval(rid, mode);
}
function apShow(info) {
  apRid = info.rid;
  $('#apName').textContent = info.name || 'جهاز';
  $('#apId').textContent = info.id || '';
  apLeft = 60;
  $('#apLeft').textContent = String(apLeft);
  $('#approve').classList.remove('hidden');
  try { $('#apReject').focus(); } catch (e) {}
  clearInterval(apTick);
  apTick = setInterval(() => {
    apLeft -= 1;
    if (apLeft <= 0) { apAnswer(null); return; }
    $('#apLeft').textContent = String(apLeft);
  }, 1000);
}
window.native.onApproval(apShow);
$('#apControl').onclick = () => apAnswer('control');
$('#apView').onclick = () => apAnswer('view');
$('#apReject').onclick = () => apAnswer(null);
document.addEventListener('keydown', e => { if (apRid != null && e.key === 'Escape') { e.preventDefault(); apAnswer(null); } });

$('#btnPanel').onclick = () => { $('#panel').classList.toggle('closed'); $('#badge').classList.add('hidden'); pokeBar(); };
$('#panelX').onclick = () => { $('#panel').classList.add('closed'); pokeBar(); };
$('#btnFs').onclick = () => document.fullscreenElement ? document.exitFullscreen() : $('#session').requestFullscreen();

// ---------- controller input capture ----------
const vid = $('#screen');
const canCtl = () => S.role === 'controller' && S.mode === 'control' && S.dc.control && S.dc.control.readyState === 'open';
const ctl = m => { if (canCtl()) S.dc.control.send(JSON.stringify(m)); };
function norm(e) {
  const r = vid.getBoundingClientRect();
  const vw = vid.videoWidth || r.width, vh = vid.videoHeight || r.height;
  const k = Math.min(r.width / vw, r.height / vh), w = vw * k, h = vh * k;
  const x = (e.clientX - r.left - (r.width - w) / 2) / w, y = (e.clientY - r.top - (r.height - h) / 2) / h;
  return { x: Math.min(1, Math.max(0, x)), y: Math.min(1, Math.max(0, y)) };
}
let moveRaf = 0, lastMove = null;
vid.addEventListener('mousemove', e => {
  if (!canCtl()) return;
  lastMove = norm(e);
  if (moveRaf) return;
  moveRaf = requestAnimationFrame(() => {
    moveRaf = 0;
    if (lastMove && S.dc.move && S.dc.move.readyState === 'open') S.dc.move.send(JSON.stringify({ t: 'mm', ...lastMove }));
    lastMove = null;
  });
});
vid.addEventListener('mousedown', e => {
  if (!canCtl()) return;
  e.preventDefault(); vid.focus(); ctl({ t: 'md', b: e.button, ...norm(e) });
  const w = $('#screenWrap'), r = w.getBoundingClientRect();
  const d = el('span', { className: 'ripple' }); d.style.left = e.clientX - r.left + 'px'; d.style.top = e.clientY - r.top + 'px';
  w.append(d); setTimeout(() => d.remove(), 600);
});
vid.addEventListener('mouseup', e => { if (!canCtl()) return; e.preventDefault(); ctl({ t: 'mu', b: e.button, ...norm(e) }); });
vid.addEventListener('contextmenu', e => e.preventDefault());
vid.addEventListener('wheel', e => { if (!canCtl()) return; e.preventDefault(); ctl({ t: 'wh', dy: e.deltaY }); }, { passive: false });
vid.addEventListener('blur', () => ctl({ t: 'reset' }));
window.addEventListener('keydown', e => { if (canCtl() && document.activeElement === vid) { e.preventDefault(); ctl({ t: 'kd', code: e.code }); } });
window.addEventListener('keyup', e => { if (canCtl() && document.activeElement === vid) { e.preventDefault(); ctl({ t: 'ku', code: e.code }); } });

// ---------- chat ----------
function addMsg(text, mine) {
  const box = $('#msgs');
  box.append(el('div', { className: 'm ' + (mine ? 'me' : 'them'), textContent: text }));
  box.scrollTop = box.scrollHeight;
}
function notifyPanel() { if ($('#panel').classList.contains('closed')) $('#badge').classList.remove('hidden'); pokeBar(); }
function bindChat(dc) {
  dc.onmessage = e => {
    try { const m = JSON.parse(e.data); if (m.t === 'chat') { addMsg(String(m.text).slice(0, 2000), false); notifyPanel(); } } catch {}
  };
}
$('#chatForm').addEventListener('submit', e => {
  e.preventDefault();
  const text = $('#chatIn').value.trim(), dc = S.dc.chat;
  if (!text) return;
  if (!dc || dc.readyState !== 'open') return toast('الاتصال غير جاهز بعد', 'err');
  dc.send(JSON.stringify({ t: 'chat', text }));
  addMsg(text, true); $('#chatIn').value = '';
});

// ---------- file transfer ----------
function addXfer(name, label) {
  const fill = el('i'), status = el('span', { className: 'muted', textContent: label });
  $('#xfers').prepend(el('li', {}, el('div', { className: 'nm' }, el('span', { textContent: name }), status), el('div', { className: 'bar-p' }, fill)));
  return {
    set: p => { fill.style.width = Math.round(p * 100) + '%'; },
    done: (text, path) => {
      fill.style.width = '100%'; status.textContent = text;
      if (path) { const a = el('a', { textContent: 'إظهار' }); a.onclick = () => window.native.revealFile(path); status.append(' ', a); }
    }
  };
}
const waitLow = dc => new Promise(r => dc.addEventListener('bufferedamountlow', r, { once: true }));
async function sendFile(f) {
  const dc = S.dc.file;
  if (!dc || dc.readyState !== 'open') throw new Error('الاتصال غير جاهز بعد');
  if (f.size > MAX_FILE) throw new Error('الحد الأقصى لحجم الملف 500 ميغابايت');
  const ui = addXfer(f.name, 'إرسال');
  dc.bufferedAmountLowThreshold = 256 * 1024;
  dc.send(JSON.stringify({ t: 'meta', name: f.name, size: f.size }));
  for (let off = 0; off < f.size; off += CHUNK) {
    const buf = await f.slice(off, off + CHUNK).arrayBuffer();
    if (dc.readyState !== 'open') { ui.done('انقطع الإرسال'); throw new Error('انقطع الاتصال أثناء الإرسال'); }
    if (dc.bufferedAmount > 1024 * 1024) await waitLow(dc);
    dc.send(buf); ui.set(Math.min(1, (off + buf.byteLength) / f.size));
  }
  dc.send(JSON.stringify({ t: 'end' }));
  ui.done('تم الإرسال');
}
let sendChain = Promise.resolve();
function queueFiles(files) {
  for (const f of files) sendChain = sendChain.then(() => sendFile(f)).catch(err => toast(err.message, 'err'));
  if (files.length) $('#panel').classList.remove('closed');
}
$('#pick').onclick = () => $('#fileIn').click();
$('#fileIn').onchange = e => { queueFiles([...e.target.files]); e.target.value = ''; };
$('#session').addEventListener('dragover', e => { if (e.dataTransfer && [...e.dataTransfer.types].includes('Files') && S.role) $('#drop').classList.add('on'); });
$('#drop').addEventListener('dragleave', () => $('#drop').classList.remove('on'));
$('#session').addEventListener('drop', e => { $('#drop').classList.remove('on'); if (S.role && e.dataTransfer) queueFiles([...e.dataTransfer.files]); });

function bindFile(dc) {
  dc.binaryType = 'arraybuffer';
  let cur = null;
  dc.onmessage = async e => {
    if (typeof e.data === 'string') {
      let m; try { m = JSON.parse(e.data); } catch { return; }
      if (m.t === 'meta') {
        if (!(m.size >= 0 && m.size <= MAX_FILE)) { cur = null; return; }
        cur = { name: String(m.name), size: m.size, parts: [], got: 0, ui: addXfer(String(m.name), 'استلام') };
        notifyPanel();
      } else if (m.t === 'end' && cur) {
        const c = cur; cur = null;
        if (c.got !== c.size) return c.ui.done('الملف غير مكتمل');
        try { c.ui.done('تم الحفظ في التنزيلات', await window.native.saveFile(c.name, await new Blob(c.parts).arrayBuffer())); }
        catch { c.ui.done('تعذّر حفظ الملف'); }
      }
    } else if (cur) { cur.parts.push(e.data); cur.got += e.data.byteLength; cur.ui.set(cur.size ? cur.got / cur.size : 1); }
  };
}

// ---------- boot: no login, the device ID is created once and never changes ----------
(async () => {
  S.dev = await window.native.getStore();
  const abv = new URLSearchParams(location.search).get('v');
  if (abv) $('#abVer').textContent = abv;
  applyTheme(S.dev.theme || 'light');
  $('#myId').textContent = fmtId(S.dev.id);
  $('#devName').textContent = S.dev.name;
  $('#peer').value = S.dev.last ? fmtId(S.dev.last) : '';
  renderContacts();
  show('home');
  await loadServerIce();
  connectWS();
})();
