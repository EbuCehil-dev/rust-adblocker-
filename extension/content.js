/**
 * content.js — Runs in the ISOLATED WORLD of the target page.
 *
 * This script runs in the extension's content-script context, NOT in the
 * page's JavaScript context. It has access to the chrome.* API and can
 * inject scripts into the page via a <script> tag.
 *
 * Responsibilities:
 *  1. Check if the current URL is a target site (YouTube / Twitch / Amazon)
 *  2. Lazy-load the WASM engine ONLY on target sites (0 MB on other sites)
 *  3. Inject injected.js into the page's MAIN WORLD (to hook fetch/XHR)
 *  4. Relay messages between the page and the WASM engine
 *
 * Memory note:
 *  - On non-target sites: this script runs but does nothing. ~0 MB extra.
 *  - On target sites: WASM engine is loaded. ~15-30 MB extra.
 *  - When the tab becomes hidden: WASM instance is released. ~0 MB.
 */

// ── Target site detection ────────────────────────────────────────────────

const TARGET_PATTERNS = [
  /youtube\.com$/,
  /twitch\.tv$/,
  /amazon\.(com|co\.jp|de|co\.uk)$/,
  /primevideo\.com$/,
];

function isTargetSite(url) {
  try {
    const host = new URL(url).hostname;
    return TARGET_PATTERNS.some(p => p.test(host));
  } catch {
    return false;
  }
}

// ── State ────────────────────────────────────────────────────────────────

let wasmExports = null;  // WASM exports (matchesUrl, initRules, etc.)
let rulesLoaded  = false;
let enabled      = true;

// ── Lazy WASM loading ────────────────────────────────────────────────────

/**
 * Load and instantiate the WASM engine via wasm-bindgen's glue.
 *
 * Uses the pre-generated `adblock_engine.js` which knows how to import
 * the `adblock_engine_bg.wasm` module.
 */
async function loadWasmEngine() {
  if (wasmExports) return; // Already loaded

  try {
    // 1. Import the wasm-bindgen generated JS glue.
    const glueModule = await import(chrome.runtime.getURL('assets/adblock_engine.js'));

    // 2. Load the WASM binary as an ArrayBuffer.
    const wasmUrl = chrome.runtime.getURL('assets/adblock_engine_bg.wasm');
    const wasmResp = await fetch(wasmUrl);
    const wasmBytes = await wasmResp.arrayBuffer();

    // 3. Instantiate via wasm-bindgen's init functionality.
    wasmExports = await glueModule.default(wasmBytes);

    // 4. Load rules from background storage.
    const rulesB64 = await getRulesFromBackground();
    if (rulesB64) {
      const rulesText = uint8ArrayToBase64(base64ToUint8Array(rulesB64));
      wasmExports.initRules(rulesText);
      rulesLoaded = true;
    }

    console.debug('[rustadblock] WASM engine loaded, rules:', rulesLoaded ? 'yes' : 'no');
  } catch (err) {
    console.error('[rustadblock] Failed to load WASM engine:', err);
    wasmExports = null;
  }
}

// ── Page injection (Main World) ─────────────────────────────────────────

/**
 * Inject injected.js into the page's main world.
 *
 * The injected script hooks `window.fetch` and `XMLHttpRequest` BEFORE
 * any page JS runs (we run at document_start).
 */
function injectPageScript() {
  const script = document.createElement('script');
  script.src = chrome.runtime.getURL('injected.js');
  script.onload = () => script.remove(); // Clean up after injection
  (document.head || document.documentElement).appendChild(script);
}

// ── IPC: page → content → WASM ──────────────────────────────────────────

/**
 * Listen for messages from the injected page script.
 *
 * The injected script posts messages via `window.postMessage`.
 * The content script (isolated world) receives them and forwards
 * to the WASM engine if needed.
 */
window.addEventListener('message', (event) => {
  // Only process messages from our own injected script.
  if (event.source !== window) return;
  if (!event.data || event.data.source !== 'rustadblock-injected') return;

  const { type, payload } = event.data;

  switch (type) {
    case 'FETCH_INTERCEPT':
      handleFetchIntercept(payload);
      break;

    case 'XSRF_INTERCEPT':
      handleXhrIntercept(payload);
      break;

    case 'YT_PLAYER_RESPONSE':
      handleYouTubePlayerResponse(payload);
      break;

    case 'HLS_PLAYLIST':
      handleHlsPlaylist(payload);
      break;

    case 'PING':
      // Injected script is alive — respond so it knows the content
      // script is ready.
      window.postMessage({ source: 'rustadblock-content', type: 'READY' }, '*');
      break;

    default:
      break;
  }
});

// ── Handler implementations ────────────────────────────────────────────

/**
 * Intercept a fetch() call and check if the URL should be blocked.
 */
function handleFetchIntercept(payload) {
  if (!enabled || !wasmExports || !rulesLoaded) return;

  const { url, requestId } = payload;

  // Quick pre-check in JS before hitting WASM (cheap for most URLs).
  if (shouldBlockByDnr(url)) {
    // Already handled by declarativeNetRequest — skip.
    return;
  }

  // Use WASM engine for the actual rule match.
  const result = wasmExports.matchesUrl(url);
  // result: 0 = allowed, 1 = blocked (network), 2 = blocked (element)

  if (result > 0) {
    // Tell the page script to abort this request.
    window.postMessage({
      source: 'rustadblock-content',
      type: 'FETCH_BLOCK',
      payload: { requestId },
    }, '*');
  }
}

/**
 * Intercept an XMLHttpRequest call.
 */
function handleXhrIntercept(payload) {
  if (!enabled || !wasmExports || !rulesLoaded) return;

  const { url, xhrId } = payload;

  if (shouldBlockByDnr(url)) return;

  const result = wasmExports.matchesUrl(url);
  if (result > 0) {
    window.postMessage({
      source: 'rustadblock-content',
      type: 'XHR_ABORT',
      payload: { xhrId },
    }, '*');
  }
}

/**
 * Intercept YouTube's player response JSON and strip ad fields.
 */
function handleYouTubePlayerResponse(payload) {
  if (!enabled || !wasmExports) return;

  const { json, msgId } = payload;

  // Quick check: does this JSON contain ad markers?
  if (!wasmExports.hasAdMarkers(json)) {
    window.postMessage({
      source: 'rustadblock-content',
      type: 'YT_RESPONSE_CLEAN',
      payload: { msgId, json: json }, // No changes needed
    }, '*');
    return;
  }

  // Strip ads via WASM.
  const cleanJson = wasmExports.stripYouTubeAds(json);
  window.postMessage({
    source: 'rustadblock-content',
    type: 'YT_RESPONSE_CLEAN',
    payload: { msgId, json: cleanJson },
  }, '*');
}

/**
 * Intercept an HLS playlist and strip ad segments.
 */
function handleHlsPlaylist(payload) {
  if (!enabled || !wasmExports) return;

  const { playlist, msgId } = payload;

  const cleanPlaylist = wasmExports.stripHlsAds(playlist);
  window.postMessage({
    source: 'rustadblock-content',
    type: 'HLS_CLEAN',
    payload: { msgId, playlist: cleanPlaylist },
  }, '*');
}

// ── Utilities ────────────────────────────────────────────────────────────

/**
 * Quick JS-side pre-check: is this URL already handled by
 * declarativeNetRequest rules?
 *
 * We keep a small in-memory set of known DNR-matched patterns.
 */
const DNR_PATTERNS = [
  /googleads\.g\.doubleclick\.net/,
  /googlesyndication\.com/,
  /adservice\.google\.com/,
  /ads\.pipix\.com/,
  /ad\.doubleclick\.net/,
  /facebook\.net\/ads/,
];

function shouldBlockByDnr(url) {
  const lower = url.toLowerCase();
  return DNR_PATTERNS.some(p => p.test(lower));
}

function getRulesFromBackground() {
  return chrome.runtime.sendMessage({ type: 'GET_RULES_BROTLI' }).catch(() => null);
}

function uint8ArrayToBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function base64ToUint8Array(b64) {
  const binary = atob(b64);
  const bytes  = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

// ── Lifecycle ────────────────────────────────────────────────────────────

/**
 * Main entry point. Runs at document_start on target sites only.
 */
async function init() {
  // 1. Inject the page-level hook immediately (it's lightweight).
  injectPageScript();

  // 2. Check if the extension is enabled.
  enabled = await chrome.runtime.sendMessage({ type: 'IS_ENABLED' });

  if (!enabled) {
    console.debug('[rustadblock] Extension disabled — skipping WASM load');
    return;
  }

  // 3. Check if this is a target site.
  if (!isTargetSite(location.href)) {
    console.debug('[rustadblock] Non-target site — WASM stays unloaded');
    return;
  }

  // 4. Load the WASM engine (lazy, ~15-30 MB).
  await loadWasmEngine();

  // 5. Release WASM when the tab becomes hidden (saves RAM).
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      console.debug('[rustadblock] Tab hidden — releasing WASM');
      wasmExports = null;
      rulesLoaded  = false;
    }
  });

  // 6. Release on page hide (beforeunload).
  window.addEventListener('pagehide', () => {
    console.debug('[rustadblock] Page hiding — releasing WASM');
    wasmExports = null;
    rulesLoaded  = false;
  });
}

// Start.
init();