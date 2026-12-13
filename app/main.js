const { app, BrowserWindow, ipcMain, session, desktopCapturer, dialog, screen, shell, Menu, globalShortcut, powerSaveBlocker, clipboard } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { codeToKey } = require('./keymap');

let win = null;
let nut = null;

function getNut() {
  if (nut) return nut;
  try {
    nut = require('@nut-tree-fork/nut-js');
    nut.mouse.config.autoDelayMs = 0;
    nut.keyboard.config.autoDelayMs = 0;
  } catch (e) {
    console.error('nut-js failed to load:', e.message);
  }
  return nut;
}

const clamp = v => Math.min(1, Math.max(0, Number(v) || 0));
function toPoint(n, x, y) {
  const d = screen.getPrimaryDisplay();
  const w = Math.round(d.bounds.width * d.scaleFactor);
  const h = Math.round(d.bounds.height * d.scaleFactor);
  return new n.Point(Math.round(clamp(x) * (w - 1)), Math.round(clamp(y) * (h - 1)));
}

// ---- remote input (runs on the machine being controlled) ----
let chain = Promise.resolve();
let pendingMove = null;
let moveQueued = false;
const pressed = new Set();
const enqueue = fn => { chain = chain.then(fn).catch(e => console.error(e)); };

ipcMain.on('input', (_e, m) => {
  const n = getNut();
  if (!n || !m) return;
  const buttons = [n.Button.LEFT, n.Button.MIDDLE, n.Button.RIGHT];
  switch (m.t) {
    case 'mm':
      pendingMove = m;
      if (!moveQueued) {
        moveQueued = true;
        enqueue(() => {
          const p = pendingMove; pendingMove = null; moveQueued = false;
          return p ? n.mouse.setPosition(toPoint(n, p.x, p.y)) : null;
        });
      }
      break;
    case 'md':
    case 'mu':
      enqueue(async () => {
        if (typeof m.x === 'number') await n.mouse.setPosition(toPoint(n, m.x, m.y));
        const b = buttons[m.b] ?? n.Button.LEFT;
        if (m.t === 'md') await n.mouse.pressButton(b); else await n.mouse.releaseButton(b);
      });
      break;
    case 'wh':
      enqueue(async () => {
        const amount = Math.min(10, Math.max(1, Math.round(Math.abs(m.dy) / 40)));
        if (m.dy > 0) await n.mouse.scrollDown(amount);
        else if (m.dy < 0) await n.mouse.scrollUp(amount);
      });
      break;
    case 'kd':
    case 'ku': {
      const k = codeToKey(n.Key, m.code);
      if (k === undefined) break;
      if (m.t === 'kd') { pressed.add(k); enqueue(() => n.keyboard.pressKey(k)); }
      else { pressed.delete(k); enqueue(() => n.keyboard.releaseKey(k)); }
      break;
    }
    case 'reset':
      releaseAll();
      break;
  }
});

function releaseAll() {
  const n = nut;
  if (!n) return;
  for (const k of [...pressed]) enqueue(() => n.keyboard.releaseKey(k));
  pressed.clear();
}
ipcMain.on('input-reset', releaseAll);

// ---- incoming connection prompt: answered inside the app window ----
// The prompt lives in the renderer (the approval overlay), not in an OS dialog,
// so the person sees it in the same window and can answer it without hunting
// for a system popup. Reject is the default: no answer in 60s = reject.
const approvals = new Map();
let approvalSeq = 0;
ipcMain.handle('confirm-incoming', async (_e, { name, id }) => {
  if (!win || win.isDestroyed()) return null;
  if (win.isMinimized()) win.restore();
  win.show();
  const rid = ++approvalSeq;
  win.webContents.send('approval-request', { rid, name: String(name || ''), id: String(id || '') });
  return await new Promise(resolve => {
    const timer = setTimeout(() => { approvals.delete(rid); resolve(null); }, 60000);
    approvals.set(rid, mode => { clearTimeout(timer); resolve(mode); });
  });
});
ipcMain.on('approval-answer', (_e, msg) => {
  if (!msg) return;
  const done = approvals.get(msg.rid);
  if (!done) return;
  approvals.delete(msg.rid);
  done(msg.mode === 'control' || msg.mode === 'view' ? msg.mode : null);
});

// Clipboard access is only available to the focused application window.
function clipboardFromDesk(e) {
  return !!win && !win.isDestroyed() && win.isFocused() && e.sender === win.webContents
    && e.senderFrame === win.webContents.mainFrame;
}
ipcMain.handle('clipboard-read', e => {
  if (!clipboardFromDesk(e)) return null;
  const text = clipboard.readText();
  return text && Buffer.byteLength(text, 'utf8') <= 8192 ? text : null;
});
ipcMain.handle('clipboard-write', (e, text) => {
  if (!clipboardFromDesk(e) || typeof text !== 'string' || !text || Buffer.byteLength(text, 'utf8') > 8192) return false;
  clipboard.writeText(text);
  return true;
});

// ---- received files ----
ipcMain.handle('save-file', async (_e, { name, data }) => {
  const dir = path.join(app.getPath('downloads'), 'IcsDesk');
  await fs.promises.mkdir(dir, { recursive: true });
  const base = path.basename(String(name)).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_') || 'file';
  const ext = path.extname(base);
  const stem = path.basename(base, ext);
  let target = path.join(dir, base);
  for (let i = 1; fs.existsSync(target); i++) target = path.join(dir, `${stem} (${i})${ext}`);
  await fs.promises.writeFile(target, Buffer.from(data));
  return target;
});
ipcMain.on('reveal-file', (_e, p) => { if (typeof p === 'string') shell.showItemInFolder(p); });

// ---- local device store: permanent ID + secret, settings, saved devices ----
let store = null;
const storeFile = () => path.join(app.getPath('userData'), 'ics-desk.json');
function writeStore() {
  const tmp = storeFile() + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2));
  fs.renameSync(tmp, storeFile());
}
function newIdentity() {
  store.id = String(crypto.randomInt(100000000, 999999999));
  store.secret = crypto.randomBytes(32).toString('hex');
}
function loadStore() {
  let s = {}, cfg = {};
  try { s = JSON.parse(fs.readFileSync(storeFile(), 'utf8')); } catch {}
  try { cfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8')); } catch {}
  store = s;
  if (!/^[1-9]\d{8}$/.test(store.id || '') || !/^[0-9a-f]{64}$/.test(store.secret || '')) newIdentity();
  // An early build stored http://localhost:8080, and a stored value beats the
  // shipped one, so a machine that never opened Settings kept dialling a server
  // inside itself: it looked connected while reaching nothing. If the shipped
  // config names a real server, a stored loopback address is stale, not a
  // choice. The one exception is a loopback the person saved on purpose.
  const isLoop = v => /^https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(:\d+)?\/?$/i.test(String(v || '').trim());
  if (isLoop(store.server) && !store.localServer && cfg.server && !isLoop(cfg.server)) store.server = cfg.server;
  store.server = store.server || cfg.server || 'http://localhost:8080';
  store.ice = Array.isArray(store.ice) ? store.ice : (cfg.ice || []);
  store.contacts = Array.isArray(store.contacts) ? store.contacts : [];
  store.name = store.name || os.hostname().slice(0, 30);
  store.theme = store.theme === 'dark' ? 'dark' : 'light';
  writeStore();
}
ipcMain.handle('store-get', () => store);
ipcMain.handle('store-set', (_e, patch) => {
  for (const k of ['server', 'ice', 'contacts', 'name', 'theme', 'last', 'localServer']) if (patch && k in patch) store[k] = patch[k];
  writeStore();
  return store;
});
ipcMain.handle('reset-identity', () => { newIdentity(); writeStore(); return store; });

// ---- keep the host awake during a session
let sleepId = null;
ipcMain.on('keep-awake', (_e, on) => {
  if (on && sleepId === null) sleepId = powerSaveBlocker.start('prevent-display-sleep');
  if (!on && sleepId !== null) { powerSaveBlocker.stop(sleepId); sleepId = null; }
});

function createWindow() {
  Menu.setApplicationMenu(null);
  win = new BrowserWindow({
    width: 1180, height: 760, minWidth: 860, minHeight: 600,
    show: false,
    backgroundColor: '#F3F5FB',
    title: 'Ics Desk',
    icon: path.join(__dirname, 'build', 'icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true, autoplayPolicy: 'no-user-gesture-required' }
  });
  win.once('ready-to-show', () => win.show());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', e => e.preventDefault());
  win.webContents.on('render-process-gone', () => { releaseAll(); win.reload(); });
  // The window shows its own version; hand it the packaged one so the About line
  // can never drift from the build.
  win.loadFile('index.html', { query: { v: app.getVersion() } });
}

// only one instance at a time
if (!app.requestSingleInstanceLock()) { app.quit(); }
else app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });

process.on('uncaughtException', e => console.error('uncaught:', e));
process.on('unhandledRejection', e => console.error('unhandled:', e));

app.whenReady().then(() => {
  // emergency stop for the person being controlled
  globalShortcut.register('Control+Shift+Q', () => { releaseAll(); if (win) win.webContents.send('emergency-stop'); });
  // Lets the renderer call getDisplayMedia() and get the primary screen without a picker.
  // Screen + (on Windows) system audio via loopback.
  session.defaultSession.setDisplayMediaRequestHandler((req, cb) => {
    desktopCapturer.getSources({ types: ['screen'] })
      .then(s => cb(req.audioRequested ? { video: s[0], audio: 'loopback' } : { video: s[0] }))
      .catch(() => cb({}));
  });
  // Microphone for voice chat.
  session.defaultSession.setPermissionRequestHandler((_wc, perm, cb) => cb(['media', 'display-capture'].includes(perm)));
  session.defaultSession.setPermissionCheckHandler((_wc, perm) => ['media', 'display-capture'].includes(perm));
  loadStore();
  getNut();
  createWindow();
});
app.on('will-quit', () => globalShortcut.unregisterAll());
app.on('window-all-closed', () => app.quit());
