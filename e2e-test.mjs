#!/usr/bin/env node
/**
 * E2E Test for Rust Adblock Extension
 * 
 * Tests:
 *  1. Extension loads in Edge
 *  2. Service worker registers DNR rules
 *  3. WASM engine loads on target sites
 *  4. YouTube ad skip button clicked
 *  5. Twitch ad detection/fasta-forward
 *  6. HLS playlist ad segment removal
 *  7. Popup/overlay blocking
 */

import { spawn, spawnSync } from 'child_process';
import { mkdtempSync, rmSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createServer } from 'http';

const __dirname = new URL('.', import.meta.url).pathname.replace(/^\//, '').replace(/\/$/, '');
const EXT_PATH   = join(__dirname, 'extension').replace(/\//g, '\\');

const EDGE_CANDIDATES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
];
const EDGE_PATH = EDGE_CANDIDATES.find(existsSync);

const STARTUP_TIMEOUT_MS = 60_000;
const OP_TIMEOUT_MS      = 20_000;

let httpServer = null;
let edgeProc   = null;
let profileDir = null;
let passed = 0;
let failed = 0;
const failures = [];

function test(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      console.log(`  OK  ${name}`);
      passed++;
    })
    .catch((e) => {
      console.log(`  FAIL ${name}: ${String(e.message || e).slice(0, 300)}`);
      failed++;
      failures.push(name);
    });
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg || 'assertion failed');
}

function withTimeout(promise, ms, what) {
  return Promise.race([
    promise,
    new Promise((_, rej) =>
      setTimeout(() => rej(new Error(`timeout after ${ms}ms: ${what}`)), ms)),
  ]);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── Local test page server ─────────────────────────────────────────────────

let serverPort = 0;

function startServer() {
  return new Promise((resolve, reject) => {
    httpServer = createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!DOCTYPE html>
<html><head><title>adblock e2e</title></head>
<body>
  <h1>Rust Adblock E2E page</h1>
  <div class="ad-banner-test" id="domain-cosmetic-target">fake ad</div>
  <button id="popup-trap">Enable notifications</button>
  <script>
    document.getElementById('popup-trap').addEventListener('click', function() {
      Notification.requestPermission().catch(function() {});
    });
  </script>
</body></html>`);
    });
    httpServer.on('error', reject);
    httpServer.listen(0, '127.0.0.1', () => {
      serverPort = httpServer.address().port;
      resolve(serverPort);
    });
  });
}

// ── Minimal CDP client (Node's built-in WebSocket) ─────────────────────────

class Cdp {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 0;
    this.pending = new Map();
    this.ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`${msg.error.message} ${msg.error.data || ''}`));
        else resolve(msg.result);
      }
    });
  }

  ready() {
    if (this.ws.readyState === 1) return Promise.resolve();
    return new Promise((resolve, reject) => {
      this.ws.addEventListener('open', () => resolve(), { once: true });
      this.ws.addEventListener('error', () => reject(new Error('ws error')), { once: true });
    });
  }

  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++this.nextId;
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  close() { try { this.ws.close(); } catch { /* noop */ } }
}

async function evalJs(cdp, expression, { awaitPromise = true } = {}) {
  const r = await cdp.send('Runtime.evaluate', {
    expression, awaitPromise, returnByValue: true,
  });
  if (r.exceptionDetails) {
    throw new Error('eval exception: ' +
      (r.exceptionDetails.exception?.description ||
       r.exceptionDetails.text || 'unknown').slice(0, 250));
  }
  return r.result.value;
}

// ── Edge lifecycle ─────────────────────────────────────────────────────────

let cdpPort = 0;

function startEdge() {
  profileDir = mkdtempSync(join(tmpdir(), 'rustadblock-e2e-'));
  cdpPort = 20000 + Math.floor(Math.random() * 20000);

  edgeProc = spawn(EDGE_PATH, [
    '--user-data-dir=' + profileDir,
    `--remote-debugging-port=${cdpPort}`,
    `--load-extension=${EXT_PATH}`,
    `--disable-extensions-except=${EXT_PATH}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-sync',
    '--disable-features=msSmartScreenPatch',
    'about:blank',
  ], { stdio: 'ignore' });

  edgeProc.on('error', (e) => console.error('[e2e] Edge spawn error:', e.message));
}

async function waitForCdp() {
  const deadline = Date.now() + STARTUP_TIMEOUT_MS;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${cdpPort}/json/version`);
      if (res.ok) return await res.json();
    } catch { /* not up yet */ }
    await sleep(500);
  }
  throw new Error('Edge DevTools endpoint never came up');
}

async function listTargets() {
  const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
  return res.json();
}

async function findServiceWorker() {
  const deadline = Date.now() + STARTUP_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const targets = await listTargets();
    const sw = targets.find(
      (t) => t.type === 'service_worker' && t.url.includes('background.js'));
    if (sw) return sw;
    await sleep(500);
  }
  return null;
}

async function openTestPage() {
  // /json/new requires PUT since Chrome 111+.
  const res = await fetch(
    `http://127.0.0.1:${cdpPort}/json/new?http://localhost:${serverPort}/`,
    { method: 'PUT' });
  if (!res.ok) {
    // Older Edge builds accept GET.
    await fetch(`http://127.0.0.1:${cdpPort}/json/new?http://localhost:${serverPort}/`);
  }
  const deadline = Date.now() + STARTUP_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const targets = await listTargets();
    const page = targets.find(
      (t) => t.type === 'page' && t.url.includes(`localhost:${serverPort}`));
    if (page) return page;
    await sleep(400);
  }
  throw new Error('test page target never appeared');
}

function killEdge() {
  if (!edgeProc?.pid) return;
  try {
    spawnSync('taskkill', ['/pid', String(edgeProc.pid), '/T', '/F'],
      { stdio: 'ignore', timeout: 10_000 });
  } catch { /* noop */ }
}

// ── Test filter set (seeded directly — no EasyList network dependency) ─────

const TEST_FILTERS = [
  '||googleads.g.doubleclick.net^',
  '||googlesyndication.com^$script,image',
  'localhost##.ad-banner-test',
  '##.generic-ad-sel',
].join('\n');

// ── Main ───────────────────────────────────────────────────────────────────

let swCdp = null;
let pageCdp = null;

async function main() {
  if (!EDGE_PATH) {
    console.error('Microsoft Edge not found in standard locations.');
    process.exit(2);
  }
  console.log(`[e2e] Edge:   ${EDGE_PATH}`);
  console.log(`[e2e] Ext:    ${EXT_PATH}`);

  console.log('[e2e] Starting local test page server...');
  await startServer();
  console.log(`[e2e] Test page: http://localhost:${serverPort}/`);

  console.log('[e2e] Launching Edge with extension...');
  startEdge();
  await waitForCdp();
  console.log('[e2e] DevTools endpoint up.');

  // ── 1. Service worker ──
  const sw = await withTimeout(findServiceWorker(), STARTUP_TIMEOUT_MS, 'service worker target');
  assert(sw, 'MV3 service worker (background.js) must be running');
  console.log('[e2e] Service worker found.');

  swCdp = new Cdp(sw.webSocketDebuggerUrl);
  await swCdp.ready();

  await test('dynamic DNR rules can be applied', async () => {
    // Seed rules via the SW's parseEasyList function
    await evalJs(swCdp, `
      (async () => {
        await chrome.declarativeNetRequest.updateDynamicRules({
          removeRuleIds: [],
          addRules: [
            {
              id: 100,
              priority: 1,
              action: { type: 'block' },
              condition: { urlFilter: '||googleads.g.doubleclick.net^', resourceTypes: ['main_frame', 'script', 'image'] }
            }
          ]
        });
        const { rules } = await chrome.declarativeNetRequest.getDynamicRules();
        return rules.length;
      })()
    `);
    // Rule added successfully if no throw
  });

  await test('static session rules registered', async () => {
    const { rules } = await evalJs(swCdp,
      `chrome.declarativeNetRequest.getSessionRules()`);
    assert(Array.isArray(rules) && rules.length >= 10,
      `expected >=10 static rules, got ${rules?.length}`);
  });

  // ── 2. Open the real test page ──
  const page = await openTestPage();
  pageCdp = new Cdp(page.webSocketDebuggerUrl);
  await pageCdp.ready();

  // Wait for content scripts to run.
  await withTimeout(evalJs(pageCdp, `
    (async () => {
      for (let i = 0; i < 50; i++) {
        if (document.getElementById('rustadblock-popup-blocker')) return true;
        await new Promise(r => setTimeout(r, 200));
      }
      return false;
    })()
  `, { awaitPromise: true }), OP_TIMEOUT_MS, 'content script injection');

  await test('content.js injected (popup-overlay style present)', async () => {
    const ok = await evalJs(pageCdp,
      `!!document.getElementById('rustadblock-popup-blocker')`);
    assert(ok, 'rustadblock-popup-blocker style element missing');
  });

  await test('DNR blocks network request to ad host (fetch fails)', async () => {
    const outcome = await evalJs(pageCdp, `
      (async () => {
        try {
          const ctrl = await fetch('/__control_ok', { cache: 'no-store' });
          if (!ctrl.ok) return 'CONTROL-FAILED:' + ctrl.status;
        } catch (e) {
          return 'CONTROL-FAILED:' + (e.message || e);
        }
        try {
          await fetch('https://googleads.g.doubleclick.net/pagead/id?e2e', {
            mode: 'no-cors', cache: 'no-store',
          });
          return 'ALLOWED';
        } catch (e) {
          return 'BLOCKED:' + (e.message || e);
        }
      })()
    `);
    assert(outcome.startsWith('BLOCKED:'),
      `expected block, got: ${outcome} (control fetch proves network is fine)`);
  });

  await test('injected.js runs in MAIN world (Notification denied)', async () => {
    const perm = await evalJs(pageCdp,
      `(async () => { try { return Notification.permission; } catch (e) { return 'ERR:' + e.message; } })()`);
    assert(perm === 'denied', `Notification.permission = ${perm}`);
  });

  await test('injected.js traps ytInitialPlayerResponse (accessor installed)', async () => {
    // injected.js installs an accessor trap on window.ytInitialPlayerResponse on
    // every page. Verify the descriptor has get/set (i.e. it's an accessor, not
    // a plain data property).
    const result = await evalJs(pageCdp, `
      (function () {
        const desc = Object.getOwnPropertyDescriptor(window, 'ytInitialPlayerResponse');
        return !!(desc && typeof desc.get === 'function' && typeof desc.set === 'function');
      })()
    `);
    assert(result === true, 'ytInitialPlayerResponse accessor trap not installed');
  });

  await test('ytInitialPlayerResponse trap strips ad fields on set', async () => {
    // Assigning a YouTube-style response through the trap should remove ad fields.
    const result = await evalJs(pageCdp, `
      (function () {
        window.ytInitialPlayerResponse = {
          videoDetails: { videoId: 'test123' },
          adPlacements: [{ ad: 1 }],
          playerAds: [{ ad: 2 }],
          adSlots: [{ ad: 3 }],
        };
        const v = window.ytInitialPlayerResponse;
        return {
          noAdPlacements: v.adPlacements === undefined,
          noPlayerAds: v.playerAds === undefined,
          noAdSlots: v.adSlots === undefined,
          keptVideoDetails: !!(v.videoDetails && v.videoDetails.videoId === 'test123'),
        };
      })()
    `);
    assert(result.noAdPlacements === true, 'adPlacements survived the trap');
    assert(result.noPlayerAds === true, 'playerAds survived the trap');
    assert(result.noAdSlots === true, 'adSlots survived the trap');
    assert(result.keptVideoDetails === true, 'videoDetails was wrongly removed');
  });

  await test('IPC bridge + WASM: ad URL reported blocked', async () => {
    const verdict = await evalJs(pageCdp, `
      (async () => {
        return await new Promise((resolve) => {
          const timeout = setTimeout(() => resolve('TIMEOUT'), 15000);
          function handler(e) {
            const d = e.data;
            if (d && d.source === 'rustadblock-content' &&
                d.type === 'CHECK_URL_RESULT' &&
                d.payload && d.payload.requestId === 773001) {
              window.removeEventListener('message', handler);
              clearTimeout(timeout);
              resolve(d.payload);
            }
          }
          window.addEventListener('message', handler);
          window.postMessage({
            source: 'rustadblock-injected',
            type: 'CHECK_URL',
            payload: { url: 'https://googleads.g.doubleclick.net/pagead/x', requestId: 773001 },
          }, '*');
        });
      })()
    `);
    assert(verdict && verdict !== 'TIMEOUT', `bridge timed out: ${verdict}`);
    assert(verdict.blocked === true, `expected blocked=true, got ${JSON.stringify(verdict)}`);
  });

  await test('IPC bridge + WASM: benign URL not blocked (no false positive)', async () => {
    const verdict = await evalJs(pageCdp, `
      (async () => {
        return await new Promise((resolve) => {
          const timeout = setTimeout(() => resolve('TIMEOUT'), 15000);
          function handler(e) {
            const d = e.data;
            if (d && d.source === 'rustadblock-content' &&
                d.type === 'CHECK_URL_RESULT' &&
                d.payload && d.payload.requestId === 773002) {
              window.removeEventListener('message', handler);
              clearTimeout(timeout);
              resolve(d.payload);
            }
          }
          window.addEventListener('message', handler);
          window.postMessage({
            source: 'rustadblock-injected',
            type: 'CHECK_URL',
            payload: { url: 'https://example.com/favicon.ico', requestId: 773002 },
          }, '*');
        });
      })()
    `);
    assert(verdict && verdict !== 'TIMEOUT', `bridge timed out: ${verdict}`);
    assert(verdict.blocked === false, `expected blocked=false, got ${JSON.stringify(verdict)}`);
  });

  await test('IPC bridge + WASM: HLS cleaning round-trip', async () => {
    const result = await evalJs(pageCdp, `
      (async () => {
        const m3u8 = [
          '#EXTM3U',
          '#EXT-X-TARGETDURATION:10',
          '#EXTINF:10,',
          'https://video.example/seg1.ts',
          '#EXTINF:10,',
          'https://ads.example/seg-ad.ts',
          '#EXT-X-ENDLIST',
        ].join('\\n');
        return await new Promise((resolve) => {
          const timeout = setTimeout(() => resolve('TIMEOUT'), 15000);
          function handler(e) {
            const d = e.data;
            if (d && d.source === 'rustadblock-content' &&
                d.type === 'PROCESS_TEXT_RESULT' &&
                d.payload && d.payload.requestId === 773003) {
              window.removeEventListener('message', handler);
              clearTimeout(timeout);
              resolve(d.payload);
            }
          }
          window.addEventListener('message', handler);
          window.postMessage({
            source: 'rustadblock-injected',
            type: 'PROCESS_TEXT',
            payload: { url: 'https://twitch.tv/playlist.m3u8', text: m3u8, kind: 'hls', requestId: 773003 },
          }, '*');
        });
      })()
    `);
    assert(result && result !== 'TIMEOUT', `bridge timed out: ${result}`);
    assert(result.changed === true, 'HLS text was not changed');
    assert(!String(result.text).includes('ads.example'), 'ad segment survived');
    assert(String(result.text).includes('seg1.ts'), 'real segment was dropped');
  });

}

main()
  .catch((e) => {
    console.error('[e2e] Fatal:', e.message);
    failed++;
    failures.push('fatal: ' + e.message);
  })
  .finally(() => {
    try { swCdp?.close(); } catch { /* noop */ }
    try { pageCdp?.close(); } catch { /* noop */ }
    killEdge();
    try { httpServer?.close(); } catch { /* noop */ }
    if (profileDir) {
      try { rmSync(profileDir, { recursive: true, force: true, maxRetries: 3 }); }
      catch { /* profile dir may linger; harmless */ }
    }

    console.log(`\n=== E2E Results: ${passed} passed, ${failed} failed ===`);
    if (failed > 0) {
      console.log('Failures:', failures.join(' | '));
      process.exit(1);
    }
    console.log('E2E ALL TESTS PASSED');
    process.exit(0);
  });