/**
 * content.js — Runs in the ISOLATED WORLD of every page (<all_urls>, document_start).
 *
 * Responsibilities:
 *  1. Inject cosmetic CSS (generic EasyList + per-domain selectors)
 *  2. Lazy-load the WASM engine (only on video sites, or on demand when a
 *     page actually requests an HLS/YouTube data URL)
 *  3. Bridge injected.js (MAIN world) to the WASM engine over postMessage:
 *       injected.js ──► content.js ──► WASM engine
 *  4. DOM automation: Twitch ad detect/fast-forward, YouTube skip click
 *
 * The MAIN-world injected.js is injected by the manifest ("world": "MAIN");
 * chrome.* does not exist there, hence this bridge.
 *
 * Memory note:
 *  - Non-video sites: WASM stays unloaded (~0 MB extra).
 *  - Video sites / video-ish requests: WASM loaded (~2-3 MB).
 *  - Hidden tabs: WASM released.
 */

// ── Target site patterns ───────────────────────────────────────────────────

const TARGET_PATTERNS = [
  /(^|\.)youtube\.com$/,
  /(^|\.)youtube-nocookie\.com$/,
  /(^|\.)twitch\.tv$/,
  /(^|\.)amazon\.[a-z.]+$/,
  /(^|\.)primevideo\.com$/,
];

function isTargetSite(url) {
  try {
    const host = new URL(url).hostname.replace(/^www\./, '');
    return TARGET_PATTERNS.some((p) => p.test(host));
  } catch {
    return false;
  }
}

// ── State ──────────────────────────────────────────────────────────────────

const MSG_SRC_INJECTED = 'rustadblock-injected';
const MSG_SRC_CONTENT  = 'rustadblock-content';

let enabled = true;
let engineApi = null;   // wrapped WASM exports (module namespace)
let wasmLoading = null; // in-flight load promise

// ── WASM engine (lazy) ─────────────────────────────────────────────────────

async function loadRulesText() {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage({ type: 'GET_RULES_TEXT' }, (text) => {
        // Last-chance error swallowing: message port can close on SW restart.
        if (chrome.runtime.lastError) return resolve('');
        resolve(typeof text === 'string' ? text : '');
      });
    } catch (_) { resolve(''); }
  });
}

async function ensureWasm() {
  if (engineApi) return true;
  if (wasmLoading) return wasmLoading;

  wasmLoading = (async () => {
    try {
      const glueUrl = chrome.runtime.getURL('assets/adblock_engine.js');
      const glueModule = await import(glueUrl);

      // wasm-pack --target web: wrapped exports live on the MODULE NAMESPACE.
      // default() only initializes and returns the raw exports object —
      // calling wrapped functions off the raw object silently corrupts args.
      const wasmUrl = chrome.runtime.getURL('assets/adblock_engine_bg.wasm');
      const wasmBytes = await (await fetch(wasmUrl)).arrayBuffer();
      await glueModule.default({ module_or_path: wasmBytes });

      const rulesText = await loadRulesText();
      if (rulesText) {
        const count = glueModule.initRules(rulesText);
        console.debug('[rustadblock] WASM engine loaded with', count, 'rules');
      } else {
        console.debug('[rustadblock] WASM engine loaded (no rules text yet)');
      }

      engineApi = glueModule;
      return true;
    } catch (err) {
      console.error('[rustadblock] Failed to load WASM:', err);
      return false;
    } finally {
      wasmLoading = null;
    }
  })();

  return wasmLoading;
}

function releaseWasm() {
  engineApi = null;
}

// ── Bridge: injected.js (MAIN world) ↔ WASM ────────────────────────────────

function replyToInjected(type, payload) {
  try {
    window.postMessage({ source: MSG_SRC_CONTENT, type, payload }, '*');
  } catch (_) {}
}

window.addEventListener('message', async (event) => {
  if (event.source !== window) return;
  const data = event.data;
  if (!data || data.source !== MSG_SRC_INJECTED) return;

  if (data.type === 'HELLO') {
    replyToInjected('READY', { enabled });
    return;
  }

  if (!enabled) return;
  const payload = data.payload || {};

  if (data.type === 'CHECK_URL') {
    let blocked = false;
    if (await ensureWasm()) {
      try { blocked = engineApi.matchesUrl(payload.url) === 1; } catch (_) {}
    }
    replyToInjected('CHECK_URL_RESULT', {
      requestId: payload.requestId,
      blocked,
    });
    return;
  }

  if (data.type === 'PROCESS_TEXT') {
    let text = payload.text;
    let changed = false;

    if (await ensureWasm()) {
      try {
        const clean = payload.kind === 'hls'
          ? engineApi.stripHlsAds(payload.text)
          : engineApi.stripYouTubeAds(payload.text);
        if (typeof clean === 'string' && clean !== payload.text) {
          text = clean;
          changed = true;
        }
      } catch (e) {
        console.debug('[rustadblock] WASM strip failed:', e);
      }
    }

    replyToInjected('PROCESS_TEXT_RESULT', {
      requestId: payload.requestId,
      text,
      changed,
    });
  }
});

// ── Cosmetic CSS ───────────────────────────────────────────────────────────

function getCssFromBackground(host) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage({ type: 'GET_COSMETIC_CSS', host }, (css) => {
        if (chrome.runtime.lastError) return resolve('');
        resolve(typeof css === 'string' ? css : '');
      });
    } catch (_) { resolve(''); }
  });
}

async function injectCosmeticCSS() {
  const cssText = await getCssFromBackground(location.hostname);
  if (cssText) {
    const old = document.getElementById('rustadblock-style');
    if (old) old.remove();
    const style = document.createElement('style');
    style.id = 'rustadblock-style';
    style.textContent = cssText;
    (document.head || document.documentElement).appendChild(style);
  }
}

// ── Twitch ad detection and fast-forward (DOM level) ───────────────────────

function handleTwitchAds() {
  const observer = new MutationObserver((mutations) => {
    for (const m of mutations) {
      for (const n of m.addedNodes) {
        if (n.nodeType !== Node.ELEMENT_NODE) continue;

        if (n.textContent?.includes('Reklam') || n.textContent?.includes('Advertisement')) {
          fastForwardTwitchAd();
          continue;
        }

        const adContainer = n.querySelector?.('.tw-video-ad, [data-test-selector="ad-banner"], [data-a-target="video-ad-label"], .ad-container') ||
                            n.closest?.('.tw-video-ad, [data-test-selector="ad-banner"], [data-a-target="video-ad-label"], .ad-container');
        if (adContainer) handleTwitchAdContainer(adContainer);
      }
    }
  });

  observer.observe(document.documentElement, { childList: true, subtree: true });

  setTimeout(() => {
    const adEl = document.querySelector('.tw-video-ad, [data-test-selector="ad-banner"], .ad-container');
    if (adEl) handleTwitchAdContainer(adEl);
  }, 1000);
}

function fastForwardTwitchAd() {
  const video = document.querySelector('video');
  if (video && video.duration && video.currentTime < video.duration - 1) {
    video.currentTime = video.duration;
    video.muted = true;
    console.debug('[rustadblock] Fast-forwarded Twitch ad');
  }
}

function handleTwitchAdContainer(container) {
  container.style.setProperty('display', 'none', 'important');
  const video = container.querySelector('video') || document.querySelector('video');
  if (video && video.duration) {
    video.currentTime = video.duration;
    video.muted = true;
  }
}

// ── YouTube skip button auto-click (DOM level) ─────────────────────────────

function handleYouTubeSkip() {
  const clickSkip = () => {
    const btn = document.querySelector('.ytp-skip-ad-button, .ytp-ad-skip-button, .ytp-ad-skip-button-modern');
    if (btn) {
      setTimeout(() => { try { btn.click(); } catch (_) {} }, 100);
    }
  };

  const observer = new MutationObserver(clickSkip);
  observer.observe(document.documentElement, { childList: true, subtree: true });
  setTimeout(clickSkip, 300);
}

// ── Popup overlay CSS (DOM level; window.open is blocked in MAIN world) ────

function injectPopupOverlayCSS() {
  const style = document.createElement('style');
  style.id = 'rustadblock-popup-blocker';
  style.textContent = `
    .tab-iframe-container, .notification-container,
    .permission-container, .permission-popup, .notification-prompt {
      display: none !important;
    }
  `;
  (document.head || document.documentElement).appendChild(style);
}

// ── IPC helpers ────────────────────────────────────────────────────────────

function isEnabledFromBackground() {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage({ type: 'IS_ENABLED' }, (res) => {
        if (chrome.runtime.lastError) return resolve(true);
        resolve(res !== false);
      });
    } catch (_) { resolve(true); }
  });
}

// ── Main initialization ────────────────────────────────────────────────────

async function init() {
  enabled = await isEnabledFromBackground();
  if (!enabled) {
    console.debug('[rustadblock] Extension disabled');
    return;
  }

  // 1. Bridge for the MAIN-world injected.js (must exist immediately).
  //    (Listener is installed above at top level.)

  // 2. Cosmetic CSS for all sites.
  await injectCosmeticCSS();
  injectPopupOverlayCSS();

  // 3. Video sites: pre-load WASM + DOM automation.
  if (isTargetSite(location.href)) {
    await ensureWasm();

    const host = location.hostname.toLowerCase();
    if (host.includes('twitch')) handleTwitchAds();
    if (host.includes('youtube')) handleYouTubeSkip();
    // Amazon/PrimeVideo: WASM handles HLS via the injected.js fetch hook.
  }

  // 4. Release WASM memory when the tab is hidden.
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) releaseWasm();
  });
  window.addEventListener('pagehide', releaseWasm);
}

init();
