'use strict';
// Claude Code hook: tells PhoneDeck that Claude is waiting for a permission answer,
// or that it no longer is, plus which hook ran and the tool's name for the status tile. It only reports; it never answers a prompt or prints anything,
// and it always exits 0 so it can never get in Claude Code's way.
//
//   node claude-alert.js notify   (Notification hook, matcher "permission_prompt")
//   node claude-alert.js clear    (after a tool runs, a prompt is sent, or Claude stops)

const fs = require('fs');
const path = require('path');
const http = require('http');

const event = process.argv[2] === 'notify' ? 'notify' : 'clear';
const done = () => process.exit(0);
setTimeout(done, 2500).unref(); // never hang

let cfg;
try { cfg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config.json'), 'utf8')); } catch { done(); }

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { input += c; if (input.length > 100000) input = input.slice(0, 100000); });
process.stdin.on('error', send);
process.stdin.on('end', send);

let sent = false;
function send() {
  if (sent) return;
  sent = true;
  let h = {};
  try { h = JSON.parse(input); } catch { /* no input */ }
  const body = JSON.stringify({
    event,
    message: h.message || '',
    project: h.cwd ? path.basename(h.cwd) : '',
    session: h.session_id || '',
    hook: h.hook_event_name || '', // which hook ran, for the session status tile
    tool: h.tool_name || '', // only the tool's name (Bash, Edit...), never what it was asked to do
  });
  const req = http.request({
    host: '127.0.0.1', port: Number(process.env.PHONEDECK_PORT) || cfg.port || 8765, path: '/api/claude', method: 'POST', timeout: 1500,
    headers: { 'Content-Type': 'application/json', 'X-Token': cfg.token, 'Content-Length': Buffer.byteLength(body) },
  }, (res) => { res.resume(); res.on('end', done); });
  req.on('error', done); // PhoneDeck not running: nothing to do
  req.on('timeout', () => { req.destroy(); done(); });
  req.end(body);
}
