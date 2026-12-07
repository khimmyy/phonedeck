'use strict';
// PhoneDeck: shows this PC's stats on a phone's browser over Wi-Fi.
// Uses only Node.js built-ins plus two small PowerShell helper scripts.

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const readline = require('readline');
const { spawn, execFile } = require('child_process');

const ROOT = __dirname;
const CONFIG_PATH = path.join(ROOT, 'config.json');

// ---------- config ----------

function makeToken() {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789'; // no look-alike characters
  let t = '';
  for (let i = 0; i < 10; i++) t += alphabet[crypto.randomInt(alphabet.length)];
  return t;
}

function loadConfig() {
  let cfg = {};
  try { cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')); } catch { /* first run */ }
  let changed = false;
  if (!Number.isInteger(cfg.port)) { cfg.port = 8765; changed = true; }
  if (typeof cfg.host !== 'string') { cfg.host = '0.0.0.0'; changed = true; }
  if (typeof cfg.gpu !== 'boolean') { cfg.gpu = true; changed = true; }
  if (typeof cfg.token !== 'string' || cfg.token.length < 8) { cfg.token = makeToken(); changed = true; }
  if (changed) fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2) + '\n');
  if (process.env.PORT) cfg.port = Number(process.env.PORT);
  if (process.env.HOST) cfg.host = process.env.HOST;
  if (process.argv.includes('--local') || process.argv.includes('--usb')) cfg.host = '127.0.0.1'; // nothing on the network can connect
  return cfg;
}

const cfg = loadConfig();

// ---------- stats ----------

const state = {
  host: os.hostname(),
  uptime: 0,
  cpu: { model: (os.cpus()[0] || {}).model || 'CPU', total: 0, cores: [] },
  mem: { total: os.totalmem(), used: 0 },
  gpu: null,
  disks: [],
  net: { rx: 0, tx: 0 },
  battery: null,
  procs: [],
  claude: null, // { message, project, at, answered? } from a permission prompt until someone taps Hide
  reminders: [], // upcoming: { id, text, due, repeat }
  ringing: [], // reminders that are due, until someone taps Hide: { id, text, due }
  sessions: [], // Claude Code sessions: { id, project, status, started, finished?, tool, updated }
  focus: { phase: 'idle', focusMin: 25, breakMin: 5, done: 0, day: '' }, // focus timer, see below
  media: null, // now playing: { title, artist, album, app, status, pos, dur, upd, artId }
  now: 0, // this PC's clock, so screens can count down even if their clock is off
};

const sum = (o) => Object.values(o).reduce((a, b) => a + b, 0);
const round1 = (n) => Math.round(n * 10) / 10;

let prevCpu = os.cpus();
function sampleCpu() {
  const cur = os.cpus();
  const cores = cur.map((c, i) => {
    const p = prevCpu[i];
    if (!p) return 0;
    const total = sum(c.times) - sum(p.times);
    const idle = c.times.idle - p.times.idle;
    return total > 0 ? Math.max(0, Math.min(100, (1 - idle / total) * 100)) : 0;
  });
  prevCpu = cur;
  state.cpu.cores = cores.map(round1);
  state.cpu.total = round1(cores.reduce((a, b) => a + b, 0) / (cores.length || 1));
  state.mem = { total: os.totalmem(), used: os.totalmem() - os.freemem() };
  state.uptime = Math.round(os.uptime());
}

function sampleDisks() {
  const out = [];
  for (let code = 67; code <= 90; code++) { // C: to Z:
    const root = String.fromCharCode(code) + ':\\';
    try {
      if (!fs.existsSync(root)) continue;
      const s = fs.statfsSync(root);
      const total = s.blocks * s.bsize;
      const free = s.bavail * s.bsize;
      if (total > 0) out.push({ name: root.slice(0, 2), total, used: total - free });
    } catch { /* empty card reader, etc. */ }
  }
  state.disks = out;
}

let gpuFails = 0;
function sampleGpu() {
  if (!cfg.gpu || gpuFails > 5) return;
  execFile('nvidia-smi', [
    '--query-gpu=name,utilization.gpu,temperature.gpu,memory.used,memory.total,power.draw',
    '--format=csv,noheader,nounits',
  ], { timeout: 4000, windowsHide: true }, (err, stdout) => {
    if (err) { gpuFails++; state.gpu = null; return; }
    gpuFails = 0;
    const f = String(stdout).split(/\r?\n/)[0].split(',').map((s) => s.trim());
    const num = (s) => { const n = parseFloat(s); return Number.isFinite(n) ? n : null; };
    state.gpu = {
      name: f[0].replace(/^NVIDIA\s+/i, ''),
      util: num(f[1]), temp: num(f[2]),
      memUsed: num(f[3]), memTotal: num(f[4]), power: num(f[5]),
    };
  });
}

// Long-running PowerShell helper for network, battery and top processes.
let prevNet = null;
function startStatsWorker() {
  const ps = spawn('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', path.join(ROOT, 'workers', 'stats.ps1'),
  ], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
  ps.stdout.setEncoding('utf8');
  readline.createInterface({ input: ps.stdout }).on('line', (line) => {
    let d;
    try { d = JSON.parse(line.replace(/^﻿/, '')); } catch { return; }
    if (prevNet && d.ts > prevNet.ts) {
      const dt = (d.ts - prevNet.ts) / 1000;
      state.net = {
        rx: Math.max(0, (d.rx - prevNet.rx) / dt),
        tx: Math.max(0, (d.tx - prevNet.tx) / dt),
      };
    }
    prevNet = d;
    state.procs = Array.isArray(d.procs) ? d.procs : [];
    state.battery = typeof d.bat === 'number' ? { pct: d.bat, ac: !!d.ac } : null;
  });
  ps.on('exit', () => setTimeout(startStatsWorker, 5000));
}

// Long-running PowerShell helper that presses media keys.
const ACTIONS = new Set(['playpause', 'next', 'prev', 'volup', 'voldown', 'mute', 'lock']);
let controlWorker = null;
// ---------- now playing ----------
// workers/media.ps1 reads what Windows shows in its media flyout. Album art is kept here and
// served from /api/media/art, so the 1-second stats stream stays small.
let mediaArt = null; // { id, type, buf }
function appName(aumid) {
  const a = String(aumid || '');
  const known = [[/spotify/i, 'Spotify'], [/msedge/i, 'Edge'], [/chrome/i, 'Chrome'], [/brave/i, 'Brave'], [/firefox/i, 'Firefox'],
    [/opera/i, 'Opera'], [/ZuneMusic|Media\.Player/i, 'Media Player'], [/ZuneVideo/i, 'Films & TV'], [/vlc/i, 'VLC'],
    [/AppleMusic|iTunes/i, 'Apple Music'], [/YouTubeMusic/i, 'YouTube Music']];
  for (const [re, name] of known) if (re.test(a)) return name;
  return a.split('!')[0].replace(/_[a-z0-9]{10,}$/i, '').replace(/\.exe$/i, '').split(/[\\/.]/).pop().slice(0, 40);
}
function startMediaWorker() {
  const ps = spawn('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', path.join(ROOT, 'workers', 'media.ps1'),
  ], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
  ps.stdout.setEncoding('utf8');
  readline.createInterface({ input: ps.stdout, crlfDelay: Infinity }).on('line', (line) => {
    let d;
    try { d = JSON.parse(line.replace(/^﻿/, '')); } catch { return; }
    if (d.none || !d.title) { state.media = null; return; }
    if (d.newTrack) mediaArt = null;
    { // the picture can come with the track or a few seconds later
      if (d.art) {
        const buf = Buffer.from(d.art, 'base64');
        const type = buf[0] === 0x89 ? 'image/png' : buf[0] === 0xff ? 'image/jpeg' : buf.slice(8, 12).toString() === 'WEBP' ? 'image/webp' : null;
        if (type) mediaArt = { id: randHex(4), type, buf };
      }
    }
    const str = (v, n) => String(v || '').slice(0, n);
    state.media = {
      title: str(d.title, 150), artist: str(d.artist, 120), album: str(d.album, 120), app: appName(d.app),
      status: str(d.status, 20), pos: Number(d.pos) || 0, dur: Number(d.dur) || 0, upd: Number(d.upd) || Date.now(),
      artId: mediaArt ? mediaArt.id : null,
    };
  });
  ps.on('exit', (code) => setTimeout(startMediaWorker, code === 1 ? 60000 : 5000));
}

function startControlWorker() {
  controlWorker = spawn('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', path.join(ROOT, 'workers', 'control.ps1'),
  ], { windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] });
  controlWorker.on('exit', () => { controlWorker = null; setTimeout(startControlWorker, 2000); });
}

// ---------- devices and security ----------
//
// Who may connect:
// - This PC itself (and a phone plugged in by USB through `adb reverse`, which also arrives
//   as 127.0.0.1) is the admin. It can read without a code and holds the admin token.
// - Any other device must ask to connect, and you approve it on the PC. Each approved device
//   gets its own token, so you can remove one device without affecting the others.

if (!Array.isArray(cfg.devices)) cfg.devices = [];
// What the phones show, chosen on the PC in the Settings tile.
const PHONE_TILES = ['claude', 'focus', 'reminders', 'gauges', 'cores', 'network', 'disks', 'procs', 'nowplaying', 'media'];
cfg.ui = cfg.ui && typeof cfg.ui === 'object' ? cfg.ui : {};
cfg.ui.phone = Object.fromEntries(PHONE_TILES.map((k) => [k, typeof (cfg.ui.phone || {})[k] === 'boolean' ? cfg.ui.phone[k] : true]));
if (typeof cfg.ui.sound !== 'boolean') cfg.ui.sound = true;
if (typeof cfg.ui.chime !== 'boolean') cfg.ui.chime = true;
if (!(cfg.ui.focusMin >= 1 && cfg.ui.focusMin <= 180)) cfg.ui.focusMin = 25;
if (!(cfg.ui.breakMin >= 1 && cfg.ui.breakMin <= 60)) cfg.ui.breakMin = 5;
// The phone's look: tile order, size style, colour theme and night dimming.
const STYLES = ['compact', 'normal', 'large'];
const THEMES = ['default', 'oled', 'ocean', 'forest', 'sunset'];
const DEFAULT_ORDER = ['gauges', 'claude', 'focus', 'cores', 'network', 'disks', 'procs', 'reminders', 'nowplaying', 'media'];
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
function cleanOrder(list) { // every tile exactly once; unknown names dropped, missing ones added at the end
  const seen = new Set((Array.isArray(list) ? list : []).filter((k) => PHONE_TILES.includes(k)));
  return [...seen, ...DEFAULT_ORDER.filter((k) => !seen.has(k))];
}
function cleanNight(n, old) {
  n = n && typeof n === 'object' ? n : {};
  old = old || { on: false, from: '22:00', to: '07:00', level: 25, mute: true };
  const level = Math.round(Number(n.level));
  return {
    on: typeof n.on === 'boolean' ? n.on : old.on,
    from: HHMM.test(n.from) ? n.from : old.from,
    to: HHMM.test(n.to) ? n.to : old.to,
    level: level >= 5 && level <= 90 ? level : old.level, // screen brightness at night, in %
    mute: typeof n.mute === 'boolean' ? n.mute : old.mute, // no beeps at night, buzz only
  };
}
cfg.ui.order = cleanOrder(cfg.ui.order);
if (!STYLES.includes(cfg.ui.style)) cfg.ui.style = 'normal';
if (!THEMES.includes(cfg.ui.theme)) cfg.ui.theme = 'default';
cfg.ui.night = cleanNight(cfg.ui.night);
// A tile the PC puts full screen on the phones ('' = none). Phones can still change it for themselves.
if (!PHONE_TILES.includes(cfg.ui.maxTile)) cfg.ui.maxTile = '';
state.ui = cfg.ui;
Object.assign(state.focus, { focusMin: cfg.ui.focusMin, breakMin: cfg.ui.breakMin });
const saveConfig = () => {
  const { port, host, gpu, token, devices, ui } = cfg;
  const onDisk = (() => { try { return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')); } catch { return {}; } })();
  // Keep whatever port/host the file had: env vars and --local only apply to this run.
  fs.writeFileSync(CONFIG_PATH, JSON.stringify({
    port: onDisk.port ?? port, host: onDisk.host ?? host, gpu, token, devices, ui,
  }, null, 2) + '\n');
};

const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const randHex = (bytes) => crypto.randomBytes(bytes).toString('hex');
const lastSeen = new Map(); // device id -> ms

// ---------- reminders ----------
// Kept in reminders.json next to config.json. The server decides when one is due, so it rings
// on every connected screen even if the phone's browser was asleep when it was set.

const REMINDERS_PATH = path.join(ROOT, 'reminders.json');
const DAY = 24 * 60 * 60 * 1000;
const MAX_REMINDERS = 50;
let reminders = [];
try {
  reminders = JSON.parse(fs.readFileSync(REMINDERS_PATH, 'utf8'))
    .filter((r) => r && typeof r.id === 'string' && typeof r.text === 'string' && Number.isFinite(r.due))
    .map(({ id, text, due, repeat }) => ({ id, text, due, repeat: repeat === 'daily' ? 'daily' : '' }));
} catch { /* none yet */ }
function saveReminders() {
  fs.writeFile(REMINDERS_PATH, JSON.stringify(reminders, null, 2) + '\n', (err) => {
    if (err) console.log('  Could not save reminders: ' + err.message);
  });
  state.reminders = [...reminders].sort((a, b) => a.due - b.due);
}
state.reminders = [...reminders].sort((a, b) => a.due - b.due);

function checkReminders() {
  const now = Date.now();
  let changed = false;
  for (const r of reminders) {
    if (r.due > now) continue;
    // A reminder missed while PhoneDeck was off still rings once when it starts.
    state.ringing.push({ id: randHex(6), text: r.text, due: r.due });
    console.log(`  Reminder: ${r.text}`);
    if (r.repeat === 'daily') { while (r.due <= now) r.due += DAY; } else r.done = true;
    changed = true;
  }
  if (!changed) return;
  reminders = reminders.filter((r) => !r.done);
  state.ringing = state.ringing.slice(-10);
  saveReminders();
}

// ---------- Claude Code sessions ----------
// The same hooks that raise the permission alert also say when you send a prompt, when a tool
// runs and when Claude stops. That is enough to show each session as working, waiting or done.
// Only the project folder's name and the tool's name arrive here, never prompts or commands.

const MAX_SESSIONS = 6;
function trackSession(b) {
  const id = String(b.session || '').slice(0, 100);
  if (!id) return;
  const now = Date.now();
  let s = state.sessions.find((x) => x.id === id);
  if (!s) {
    if (b.hook === 'Stop') return; // nothing to show for a session we never saw working
    s = { id, project: '', status: 'working', started: now, tool: '', updated: now };
    state.sessions.unshift(s);
    state.sessions.length = Math.min(state.sessions.length, MAX_SESSIONS);
  }
  if (b.project) s.project = String(b.project).slice(0, 80);
  s.updated = now;
  if (b.event === 'notify') { s.status = 'waiting'; return; }
  switch (b.hook) {
    case 'UserPromptSubmit':
      Object.assign(s, { status: 'working', started: now, finished: undefined, tool: '' });
      break;
    case 'Stop':
      if (s.status !== 'done') Object.assign(s, { status: 'done', finished: now });
      break;
    case 'PostToolUse': case 'PostToolUseFailure': case 'PermissionDenied':
      if (s.status === 'done') Object.assign(s, { started: now, finished: undefined }); // working again without a new prompt
      s.status = 'working';
      if (b.tool) s.tool = String(b.tool).slice(0, 60);
      break;
    default:
  }
}
function pruneSessions() {
  const now = Date.now();
  state.sessions = state.sessions.filter((s) => now - s.updated < (s.status === 'done' ? 2 : 6) * 60 * 60 * 1000);
}

// ---------- focus timer ----------
// Runs on the PC so every screen shows the same countdown and it rings even if the phone's
// browser was asleep. Focus ends -> the break starts by itself and the screens ring.
// Break ends -> the timer waits ('ready') and the screens ring until someone starts the next round.
// alert: { id, kind: 'break' | 'ready' } until someone taps a button on the ring card.

function today() { return new Date().toDateString(); }
function focusPhaseEnd(silent) {
  const f = state.focus, now = Date.now();
  if (f.day !== today()) { f.day = today(); f.done = 0; }
  if (f.phase === 'focus') {
    f.done++;
    Object.assign(f, { phase: 'break', endsAt: now + f.breakMin * 60000, total: f.breakMin * 60000, left: undefined });
    if (!silent) f.alert = { id: randHex(6), kind: 'break' };
    console.log(`  Focus round done (${f.done} today). Break for ${f.breakMin} min.`);
  } else if (f.phase === 'break') {
    Object.assign(f, { phase: 'ready', endsAt: undefined, total: undefined, left: undefined });
    if (!silent) f.alert = { id: randHex(6), kind: 'ready' };
  }
}
function checkFocus() {
  const f = state.focus;
  if ((f.phase === 'focus' || f.phase === 'break') && f.left === undefined && Date.now() >= f.endsAt) focusPhaseEnd(false);
}
function focusAction(b) {
  const f = state.focus, now = Date.now();
  const mins = (v, lo, hi, dflt) => { const n = Math.round(Number(v)); return n >= lo && n <= hi ? n : dflt; };
  switch (b.action) {
    case 'start':
      f.focusMin = mins(b.focus, 1, 180, f.focusMin);
      f.breakMin = mins(b.brk, 1, 60, f.breakMin);
      if (cfg.ui.focusMin !== f.focusMin || cfg.ui.breakMin !== f.breakMin) { // remember the length for next time
        Object.assign(cfg.ui, { focusMin: f.focusMin, breakMin: f.breakMin });
        saveConfig();
      }
      Object.assign(f, { phase: 'focus', endsAt: now + f.focusMin * 60000, total: f.focusMin * 60000, left: undefined, alert: null });
      break;
    case 'pause':
      if ((f.phase === 'focus' || f.phase === 'break') && f.left === undefined) f.left = Math.max(0, f.endsAt - now);
      break;
    case 'resume':
      if (f.left !== undefined) { f.endsAt = now + f.left; f.left = undefined; }
      break;
    case 'skip': // end this phase now, without ringing
      if (f.phase === 'focus' || f.phase === 'break') focusPhaseEnd(true);
      f.alert = null;
      break;
    case 'stop':
      Object.assign(f, { phase: 'idle', endsAt: undefined, total: undefined, left: undefined, alert: null });
      break;
    case 'ack': // someone tapped the ring card
      if (f.alert && f.alert.id === String(b.id || '')) f.alert = null;
      break;
    default:
      return false;
  }
  return true;
}

const pending = new Map(); // id -> { id, name, ip, code, hash, created, status }
const PENDING_TTL = 3 * 60 * 1000;
function prunePending() {
  const now = Date.now();
  for (const [id, p] of pending) if (now - p.created > PENDING_TTL + 60000) pending.delete(id);
}

const failures = new Map(); // ip -> { count, until }
const isLoopback = (ip) => ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';

function isBlocked(ip) {
  const f = failures.get(ip);
  return !!(f && f.until > Date.now());
}
function noteFailure(ip) {
  const f = failures.get(ip) || { count: 0, until: 0 };
  f.count++;
  if (f.count >= 10) { f.until = Date.now() + 10 * 60 * 1000; f.count = 0; }
  failures.set(ip, f);
}
function adminTokenOk(given) {
  const a = Buffer.from(String(given || ''));
  const b = Buffer.from(cfg.token);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function findDevice(given) {
  if (!given) return null;
  const h = sha256(given);
  return cfg.devices.find((d) => d.hash === h) || null;
}
// Only accept Host headers that are an IP address or localhost (blocks DNS-rebinding tricks).
const HOST_RE = /^(localhost|\d{1,3}(\.\d{1,3}){3}|\[[0-9a-f:.]+\])(:\d+)?$/i;

function lanUrls() {
  const urls = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family === 'IPv4' && !a.internal) urls.push(`http://${a.address}:${cfg.port}/`);
    }
  }
  return urls;
}

// ---------- HTTP ----------

function sendJson(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}
function readJson(req, cb) {
  let body = '';
  req.on('data', (c) => { body += c; if (body.length > 2000) req.destroy(); });
  req.on('end', () => { let v = {}; try { v = JSON.parse(body); } catch { /* empty */ } cb(v || {}); });
}

const clients = new Map(); // res -> device id (or 'admin')

function dropDevice(id) {
  for (const [res, who] of clients) if (who === id) { res.end(); clients.delete(res); }
}

function devicesView() {
  prunePending();
  const online = new Set(clients.values());
  return {
    pending: [...pending.values()].filter((p) => p.status === 'pending')
      .map(({ id, name, ip, code, created }) => ({ id, name, ip: ip.replace(/^::ffff:/, ''), code, created })),
    devices: cfg.devices.map(({ id, name, added }) => ({
      id, name, added, lastSeen: lastSeen.get(id) || null, online: online.has(id),
    })),
  };
}

// viewOnly: the request came in on the USB phone's port (see USB mode below). It can look,
// hide alerts and (if allowed in Settings) use the media keys, but never change anything.
function handle(req, res, viewOnly) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  if (!HOST_RE.test(req.headers.host || '')) return sendJson(res, 421, { error: 'bad host' });

  const url = new URL(req.url, 'http://local');
  const ip = req.socket.remoteAddress;
  const local = !viewOnly && isLoopback(ip);

  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    return fs.createReadStream(path.join(ROOT, 'public', 'index.html')).pipe(res);
  }

  if (!url.pathname.startsWith('/api/')) return sendJson(res, 404, { error: 'not found' });
  if (isBlocked(ip)) return sendJson(res, 429, { error: 'too many wrong codes, wait 10 minutes' });

  // --- asking to connect (no token yet) ---
  if (req.method === 'POST' && url.pathname === '/api/pair') {
    return readJson(req, (b) => {
      prunePending();
      for (const [id, p] of pending) if (p.ip === ip && p.status === 'pending') pending.delete(id); // one request per device
      if ([...pending.values()].filter((p) => p.status === 'pending').length >= 5) {
        return sendJson(res, 429, { error: 'too many waiting requests, try again later' });
      }
      const name = String(b.name || '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 40) || 'Unnamed device';
      const token = randHex(24);
      const p = {
        id: randHex(8), name, ip, hash: sha256(token), created: Date.now(), status: 'pending',
        code: String(crypto.randomInt(1000, 10000)),
      };
      pending.set(p.id, p);
      console.log(`  ${name} (${ip.replace(/^::ffff:/, '')}) asks to connect. Code ${p.code}. Approve it at http://localhost:${cfg.port}/`);
      sendJson(res, 200, { id: p.id, token, code: p.code });
    });
  }
  if (req.method === 'GET' && url.pathname === '/api/pair/status') {
    const p = pending.get(url.searchParams.get('id') || '');
    if (!p || p.ip !== ip) return sendJson(res, 404, { status: 'unknown' });
    const status = p.status === 'pending' && Date.now() - p.created > PENDING_TTL ? 'expired' : p.status;
    return sendJson(res, 200, { status });
  }

  // --- everything else needs a token ---
  const given = req.headers['x-token'] || url.searchParams.get('t');
  const admin = local && (adminTokenOk(given) || req.method === 'GET'); // admin token is only honoured from this PC
  const device = admin ? null : viewOnly ? USB_PHONE : findDevice(given);
  if (!admin && !device) {
    if (!local) noteFailure(ip);
    return sendJson(res, 401, { error: 'not approved' });
  }
  const who = admin ? 'admin' : device.id;
  if (device) lastSeen.set(device.id, Date.now());

  if (req.method === 'GET' && url.pathname === '/api/ping') return sendJson(res, 200, { ok: true, admin });
  // Changes are made on the PC; phones only look. These are the few things a phone may do.
  const pcOnly = () => sendJson(res, 403, { error: 'manage this on the PC' });

  if (req.method === 'POST' && url.pathname === '/api/settings') {
    if (!admin) return pcOnly();
    return readJson(req, (b) => {
      const p = b.phone || {};
      for (const k of Object.keys(cfg.ui.phone)) if (typeof p[k] === 'boolean') cfg.ui.phone[k] = p[k];
      if (typeof b.sound === 'boolean') cfg.ui.sound = b.sound;
      if (typeof b.chime === 'boolean') cfg.ui.chime = b.chime;
      if (Array.isArray(b.order)) cfg.ui.order = cleanOrder(b.order);
      if (STYLES.includes(b.style)) cfg.ui.style = b.style;
      if (THEMES.includes(b.theme)) cfg.ui.theme = b.theme;
      if (b.night) cfg.ui.night = cleanNight(b.night, cfg.ui.night);
      if (typeof b.maxTile === 'string' && (b.maxTile === '' || PHONE_TILES.includes(b.maxTile))) {
        cfg.ui.maxTile = b.maxTile;
        cfg.ui.maxAt = Date.now(); // so a phone knows this is a new request, even for the same tile
      }
      saveConfig();
      sendJson(res, 200, { ok: true, ui: cfg.ui });
    });
  }

  if (req.method === 'GET' && url.pathname === '/api/info') {
    if (!admin) return sendJson(res, 403, { error: 'only from this PC' });
    return sendJson(res, 200, { token: cfg.token, urls: lanUrls(), host: cfg.host });
  }

  if (req.method === 'GET' && url.pathname === '/api/stream') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
    res.write(`retry: 3000\ndata: ${JSON.stringify(state)}\n\n`);
    clients.set(res, who);
    req.on('close', () => clients.delete(res));
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/media/art') {
    if (!mediaArt) return sendJson(res, 404, { error: 'no picture' });
    res.writeHead(200, { 'Content-Type': mediaArt.type, 'Cache-Control': 'private, max-age=86400', 'Content-Length': mediaArt.buf.length });
    return res.end(mediaArt.buf);
  }

  if (req.method === 'POST' && url.pathname === '/api/control') {
    return readJson(req, (b) => {
      if (!ACTIONS.has(b.action)) return sendJson(res, 400, { error: 'unknown action' });
      if (!admin && !cfg.ui.phone.media) return pcOnly();
      if (!controlWorker) return sendJson(res, 503, { error: 'control helper not running' });
      controlWorker.stdin.write(b.action + '\n');
      sendJson(res, 200, { ok: true, action: b.action });
    });
  }

  // --- Claude Code alerts ---
  // The Claude Code hook (hooks/claude-alert.js) runs on this PC and reports when Claude is
  // waiting for a permission answer. This only shows an alert; nothing here can answer it.
  if (req.method === 'POST' && url.pathname === '/api/claude') {
    if (!admin) return sendJson(res, 403, { error: 'only from this PC' });
    return readJson(req, (b) => {
      trackSession(b);
      if (b.event === 'notify') {
        state.claude = {
          message: String(b.message || 'Claude needs your permission').slice(0, 200),
          project: String(b.project || '').slice(0, 80),
          session: String(b.session || '').slice(0, 100),
          at: Date.now(),
        };
        console.log(`  Claude is waiting: ${state.claude.message}${state.claude.project ? ' (' + state.claude.project + ')' : ''}`);
      } else if (b.event === 'clear') {
        // Keep it on screen until someone taps Hide, but mark it answered so reminders stop.
        // Only the session that asked can mark it answered.
        const c = state.claude;
        if (c && !c.answered && (!c.session || c.session === String(b.session || ''))) c.answered = Date.now();
      } else {
        return sendJson(res, 400, { error: 'unknown event' });
      }
      sendJson(res, 200, { ok: true });
    });
  }
  if (req.method === 'POST' && url.pathname === '/api/claude/dismiss') {
    state.claude = null; // any connected screen may hide the alert
    return sendJson(res, 200, { ok: true });
  }

  // --- focus timer: any approved device ---
  if (req.method === 'POST' && url.pathname === '/api/focus') {
    return readJson(req, (b) => {
      if (!admin && b.action !== 'ack') return pcOnly();
      if (!focusAction(b)) return sendJson(res, 400, { error: 'unknown action' });
      sendJson(res, 200, { ok: true, focus: state.focus });
    });
  }

  // --- reminders: any approved device ---
  if (req.method === 'POST' && url.pathname.startsWith('/api/reminders')) {
    return readJson(req, (b) => {
      if (!admin && url.pathname !== '/api/reminders/dismiss') return pcOnly();
      if (url.pathname === '/api/reminders') {
        const text = String(b.text || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 120);
        const due = Number(b.due);
        const now = Date.now();
        if (!text) return sendJson(res, 400, { error: 'write what to remind you about' });
        if (!Number.isFinite(due) || due < now - 60000 || due > now + 366 * DAY) return sendJson(res, 400, { error: 'pick a time in the next year' });
        if (reminders.length >= MAX_REMINDERS) return sendJson(res, 400, { error: `at most ${MAX_REMINDERS} reminders` });
        reminders.push({ id: randHex(6), text, due: Math.round(due), repeat: b.repeat === 'daily' ? 'daily' : '' });
        saveReminders();
        checkReminders();
        return sendJson(res, 200, { ok: true });
      }
      if (url.pathname === '/api/reminders/remove') {
        const before = reminders.length;
        reminders = reminders.filter((r) => r.id !== String(b.id || ''));
        if (reminders.length === before) return sendJson(res, 404, { error: 'no such reminder' });
        saveReminders();
        return sendJson(res, 200, { ok: true });
      }
      if (url.pathname === '/api/reminders/dismiss') {
        // Hide only the ones that screen showed, so one that rang a moment later is not lost.
        const ids = new Set(Array.isArray(b.ids) ? b.ids.map(String) : []);
        state.ringing = state.ringing.filter((r) => !ids.has(r.id));
        return sendJson(res, 200, { ok: true });
      }
      sendJson(res, 404, { error: 'not found' });
    });
  }

  // --- managing devices: this PC only ---
  if (url.pathname.startsWith('/api/devices')) {
    if (!admin) return sendJson(res, 403, { error: 'only from this PC' });
    if (req.method === 'GET' && url.pathname === '/api/devices') return sendJson(res, 200, devicesView());
    if (req.method !== 'POST' || !adminTokenOk(given)) return sendJson(res, 403, { error: 'needs the admin token' });
    return readJson(req, (b) => {
      const id = String(b.id || '');
      if (url.pathname === '/api/devices/approve' || url.pathname === '/api/devices/deny') {
        const p = pending.get(id);
        if (!p || p.status !== 'pending') return sendJson(res, 404, { error: 'no such request' });
        if (Date.now() - p.created > PENDING_TTL) { p.status = 'expired'; return sendJson(res, 410, { error: 'request expired' }); }
        if (url.pathname.endsWith('/approve')) {
          p.status = 'approved';
          cfg.devices.push({ id: p.id, name: p.name, hash: p.hash, added: new Date().toISOString() });
          saveConfig();
          console.log(`  Approved ${p.name}.`);
        } else {
          p.status = 'denied';
          console.log(`  Denied ${p.name}.`);
        }
        return sendJson(res, 200, devicesView());
      }
      if (url.pathname === '/api/devices/remove') {
        const before = cfg.devices.length;
        cfg.devices = cfg.devices.filter((d) => d.id !== id);
        if (cfg.devices.length === before) return sendJson(res, 404, { error: 'no such device' });
        saveConfig();
        dropDevice(id);
        console.log('  Removed a device.');
        return sendJson(res, 200, devicesView());
      }
      sendJson(res, 404, { error: 'not found' });
    });
  }

  sendJson(res, 404, { error: 'not found' });
}
const server = http.createServer((req, res) => handle(req, res, false));

// ---------- USB mode ----------
// The phone's 127.0.0.1:PORT is forwarded to VIEW_PORT on this PC, not to PORT. Both arrive as
// 127.0.0.1, so a separate port is how PhoneDeck tells the USB phone (view only) from this PC.
const VIEW_PORT = Number(process.env.VIEW_PORT) || cfg.port + 1;
const USB_PHONE = { id: 'usb', name: 'Phone (USB)' };
const viewServer = http.createServer((req, res) => handle(req, res, true));
// With --usb, keep asking adb to forward the phone's localhost:PORT to this PC.
// Repeating it every few seconds means unplugging and replugging just works.
let usbState = '';
// Find adb where winget installs it, so this works even in a window opened before the install.
function findAdb() {
  const winget = path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet');
  const candidates = [path.join(winget, 'Links', 'adb.exe')];
  try {
    for (const d of fs.readdirSync(path.join(winget, 'Packages'))) {
      if (d.startsWith('Google.PlatformTools')) candidates.push(path.join(winget, 'Packages', d, 'platform-tools', 'adb.exe'));
    }
  } catch { /* winget not used */ }
  candidates.push(path.join(process.env.LOCALAPPDATA || '', 'Android', 'Sdk', 'platform-tools', 'adb.exe'));
  return candidates.find((p) => fs.existsSync(p)) || 'adb';
}
const ADB = findAdb();
function usbForward() {
  execFile(ADB, ['reverse', `tcp:${cfg.port}`, `tcp:${VIEW_PORT}`], { timeout: 5000, windowsHide: true }, (err, _out, errOut) => {
    let next;
    if (err && err.code === 'ENOENT') next = 'adb is not installed. Run: winget install Google.PlatformTools, then open a new window.';
    else if (err) next = /unauthorized/i.test(String(errOut)) ? "Phone found. Tap Allow on the phone's USB debugging prompt."
      : 'Waiting for the phone. Plug it in with USB debugging on.';
    else next = `Phone connected by USB. In Chrome on the phone, open http://127.0.0.1:${cfg.port}/`;
    if (next !== usbState) { usbState = next; console.log('  ' + next); }
  });
}

// ---------- start ----------

sampleCpu();
sampleDisks();
sampleGpu();
startStatsWorker();
startControlWorker();
startMediaWorker();

setInterval(() => {
  sampleCpu();
  checkReminders();
  checkFocus();
  pruneSessions();
  state.now = Date.now();
  const msg = `data: ${JSON.stringify(state)}\n\n`;
  for (const c of clients.keys()) c.write(msg);
}, 1000);
setInterval(sampleDisks, 10000);
setInterval(sampleGpu, 3000);

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.log('');
    console.log(`  PhoneDeck is already running (port ${cfg.port} is in use).`);
    console.log('  Use the window that is already open, or close it first and start again.');
  } else {
    console.log('  PhoneDeck could not start: ' + err.message);
  }
  process.exit(1);
});

server.listen(cfg.port, cfg.host, () => {
  const usb = process.argv.includes('--usb');
  if (usb || process.argv.includes('--local')) { // --local also opens it, for testing the phone view on this PC
    viewServer.on('error', (err) => { console.log(`  The USB phone port ${VIEW_PORT} is not free (${err.code}). Close what uses it and restart.`); });
    viewServer.listen(VIEW_PORT, '127.0.0.1', () => { if (usb) { usbForward(); setInterval(usbForward, 4000); } });
  }
  console.log('');
  console.log('  PhoneDeck is running.');
  console.log(`  On this PC:     http://localhost:${cfg.port}/`);
  if (cfg.host === '0.0.0.0') {
    console.log('  On your phone (same Wi-Fi), open one of these and tap Ask to connect:');
    for (const u of lanUrls()) console.log('    ' + u);
  } else {
    console.log(`  Listening only on ${cfg.host}. Phones can connect only by USB (start-usb.cmd).`);
  }
  console.log('');
  console.log('  Press Ctrl+C to stop.');
});
