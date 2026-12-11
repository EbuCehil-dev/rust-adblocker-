#!/usr/bin/env node
/** Interactive CDP probe for debugging the e2e setup. */
import { spawn, spawnSync } from 'child_process';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const EXT_PATH = 'C:\\Users\\Admin\\edge-rust-adblocker\\extension';
const EDGE_PATH = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';

const profileDir = mkdtempSync(join(tmpdir(), 'rustadblock-probe-'));
const port = 20000 + Math.floor(Math.random() * 20000);

const proc = spawn(EDGE_PATH, [
  '--user-data-dir=' + profileDir,
  `--remote-debugging-port=${port}`,
  `--load-extension=${EXT_PATH}`,
  `--disable-extensions-except=${EXT_PATH}`,
  '--no-first-run', '--no-default-browser-check', 'about:blank',
], { stdio: 'ignore' });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function list() {
  const res = await fetch(`http://127.0.0.1:${port}/json/list`);
  return res.json();
}

let targets = [];
for (let i = 0; i < 40; i++) {
  try {
    targets = await list();
    if (targets.some((t) => t.type === 'service_worker')) break;
  } catch {}
  await sleep(500);
}

console.log('=== ALL TARGETS ===');
for (const t of targets) {
  console.log(`[${t.type}] ${t.url.slice(0, 90)}  ws=${(t.webSocketDebuggerUrl || '').slice(0, 60)}`);
}

const sw = targets.find((t) => t.type === 'service_worker' && t.url.includes('background.js'));
if (sw) {
  const ws = new WebSocket(sw.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    ws.addEventListener('open', res, { once: true });
    ws.addEventListener('error', rej, { once: true });
  });
  let id = 0;
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const mid = ++id;
    const onMsg = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id === mid) {
        ws.removeEventListener('message', onMsg);
        msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
      }
    };
    ws.addEventListener('message', onMsg);
    ws.send(JSON.stringify({ id: mid, method, params }));
  });

  const exprs = [
    'location.href',
    'typeof chrome',
    'Object.keys(chrome || {}).join(",")',
    'typeof rebuildFromText',
    'typeof chrome !== "undefined" ? Object.keys(chrome.declarativeNetRequest || {}).slice(0,8).join(",") : "no-chrome"',
    'typeof importScripts',
    'self.constructor?.name',
  ];
  for (const expr of exprs) {
    try {
      const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true });
      console.log(`EVAL ${expr}\n  -> ${JSON.stringify(r.result.value)} ${r.exceptionDetails ? 'EXC:' + JSON.stringify(r.exceptionDetails.exception?.description || '').slice(0, 120) : ''}`);
    } catch (e) {
      console.log(`EVAL ${expr}\n  -> SEND-ERR ${e.message}`);
    }
  }
  ws.close();
} else {
  console.log('No background.js service worker target found');
}

spawnSync('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { stdio: 'ignore' });
try { rmSync(profileDir, { recursive: true, force: true, maxRetries: 3 }); } catch {}
process.exit(0);
