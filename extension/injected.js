/**
 * injected.js — Runs in the page's MAIN WORLD (manifest "world": "MAIN").
 *
 * IMPORTANT: chrome.* APIs do NOT exist in the main world. All extension
 * communication happens through window.postMessage with content.js, which
 * relays to the WASM engine.
 *
 * Responsibilities:
 *  1. Block Notification permission prompts ("İzin Ver" / "Daha Sonra" traps)
 *  2. Block window.open popup abuse
 *  3. Trap window.ytInitialPlayerResponse and strip ad fields synchronously
 *     BEFORE YouTube's player code reads it
 *  4. Filter fetch() responses for HLS playlists (.m3u8) and YouTube player
 *     JSON through the WASM engine (stripHlsAds / stripYouTubeAds)
 *
 * Memory note: ~3 KB of code, one small Map for in-flight requests. No WASM
 * in this world — the engine lives in the content script's isolated world.
 */

// ── Constants ─────────────────────────────────────────────────────────────
const MSG_SOURCE  = 'rustadblock-injected';
const CONTENT_SRC = 'rustadblock-content';

// ── State ──────────────────────────────────────────────────────────────────

let contentReady = false;
let deactivated = false;
let nextRequestId = 1;
const pendingRequests = new Map(); // requestId → {resolve, timer}

// Saved originals for deactivation
let savedOriginalOpen = null;
let savedRequestPermission = null;
let savedPermissionGetter = null;

// ── Messaging bridge ───────────────────────────────────────────────────────

window.addEventListener('message', (event) => {
  if (event.source !== window) return;
  const data = event.data;
  if (!data || data.source !== CONTENT_SRC) return;

  if (data.type === 'READY') {
    contentReady = true;
    if (data.payload && data.payload.enabled === false && !deactivated) {
      deactivate();
    }
    return;
  }

  if (data.type === 'CHECK_URL_RESULT' || data.type === 'PROCESS_TEXT_RESULT') {
    const entry = pendingRequests.get(data.payload?.requestId);
    if (entry) {
      clearTimeout(entry.timer);
      pendingRequests.delete(data.payload.requestId);
      entry.resolve(data.payload);
    }
  }
});

function askContent(type, payload, timeoutMs = 2000) {
  return new Promise((resolve) => {
    const requestId = nextRequestId++;
    const timer = setTimeout(() => {
      pendingRequests.delete(requestId);
      resolve(null); // timeout → caller falls back to untouched data
    }, timeoutMs);

    pendingRequests.set(requestId, { resolve, timer });

    try {
      window.postMessage({ source: MSG_SOURCE, type, payload: { ...payload, requestId } }, '*');
    } catch (e) {
      clearTimeout(timer);
      pendingRequests.delete(requestId);
      resolve(null);
    }
  });
}

// ── Notification permission blocking ───────────────────────────────────────

function blockNotificationPermission() {
  try {
    if (typeof Notification === 'undefined') return;

    // Static property: Notification.permission → always "denied"
    try {
      savedPermissionGetter = Object.getOwnPropertyDescriptor(Notification, 'permission');
      Object.defineProperty(Notification, 'permission', {
        get: () => 'denied',
        configurable: true,
      });
    } catch (_) { /* older engines: property may be non-configurable */ }

    // Instance method: Notification.requestPermission() → "denied"
    const stubbed = function requestPermission(callback) {
      console.debug('[rustadblock] Notification permission request denied');
      if (typeof callback === 'function') {
        try { callback('denied'); } catch (_) {}
      }
      return Promise.resolve('denied');
    };
    try {
      savedRequestPermission = Object.getOwnPropertyDescriptor(Notification, 'requestPermission');
      Object.defineProperty(Notification, 'requestPermission', {
        value: stubbed,
        writable: true,
        configurable: true,
      });
    } catch (_) {
      Notification.requestPermission = stubbed;
    }
  } catch (e) { /* never break the page over this */ }
}

// ── Popup blocking ─────────────────────────────────────────────────────────

function blockWindowOpen() {
  savedOriginalOpen = window.open;
  window.open = function blockedOpen(url, name, features) {
    console.debug('[rustadblock] window.open blocked:', url);
    return null;
  };
  // Preserve toString so naive scripts can't detect the hook.
  try {
    window.open.toString = () => savedOriginalOpen.toString();
  } catch (_) {}
}

// Undo all hooks (extension was disabled while the page is open).
function deactivate() {
  deactivated = true;
  try {
    if (savedOriginalOpen) window.open = savedOriginalOpen;
    if (savedRequestPermission) {
      Object.defineProperty(Notification, 'requestPermission', savedRequestPermission);
    }
    if (savedPermissionGetter) {
      Object.defineProperty(Notification, 'permission', savedPermissionGetter);
    } else {
      delete Notification.permission;
    }
    // Restore the native fetch.
    window.fetch = originalFetch;
    // Remove the ytInitialPlayerResponse trap; re-expose the stripped value.
    try {
      const value = window.ytInitialPlayerResponse;
      delete window.ytInitialPlayerResponse;
      if (value !== undefined) window.ytInitialPlayerResponse = value;
    } catch (_) {}
  } catch (_) {}
}

// ── YouTube player response trap (synchronous, before player reads it) ────

const YT_AD_FIELDS = ['adPlacements', 'playerAds', 'adSlots'];

function stripYouTubeResponseObject(obj) {
  try {
    for (const field of YT_AD_FIELDS) delete obj[field];
    if (obj.playerConfig && typeof obj.playerConfig === 'object') {
      delete obj.playerConfig.adPlacements;
    }
    if (Array.isArray(obj.streamingAdaptiveFormats)) {
      obj.streamingAdaptiveFormats = obj.streamingAdaptiveFormats.filter(
        (f) => !(f.url || '').includes('&adformat=')
      );
    }
  } catch (_) {}
  return obj;
}

function trapYouTubePlayerResponse() {
  try {
    let stored = window.ytInitialPlayerResponse;

    if (stored && typeof stored === 'object') {
      stripYouTubeResponseObject(stored);
    }

    Object.defineProperty(window, 'ytInitialPlayerResponse', {
      configurable: true,
      get() { return stored; },
      set(value) {
        if (value && typeof value === 'object') {
          const hadAds = YT_AD_FIELDS.some((f) => value[f] !== undefined);
          stripYouTubeResponseObject(value);
          if (hadAds) console.debug('[rustadblock] ytInitialPlayerResponse ad fields stripped');
        }
        stored = value;
      },
    });
  } catch (e) { /* window property not configurable — page unaffected */ }
}

// ── HLS / YouTube fetch response filtering ─────────────────────────────────

const originalFetch = window.fetch;

function looksLikeHlsRequest(url) {
  return /\.m3u8/i.test(url) || /\/manifest/i.test(url);
}

function looksLikeYouTubeDataRequest(url) {
  return /youtubei\/v1\/player/i.test(url) || /\/player\?/i.test(url);
}

function isPlaylistText(text) {
  return typeof text === 'string' && text.includes('#EXTM3U');
}

function isLikelyJsonPlayerResponse(text) {
  if (typeof text !== 'string' || text.length < 2 || text[0] !== '{') return false;
  return text.includes('adPlacements') || text.includes('playerAds') ||
         text.includes('adSlots') || text.includes('adSettings');
}

function cloneResponseWithText(original, text) {
  const headers = new Headers(original.headers);
  if (!headers.has('content-length')) {
    // Some CDNs need an updated length; harmless when absent.
  }
  return new Response(text, {
    status: original.status,
    statusText: original.statusText,
    headers,
  });
}

window.fetch = async function patchedFetch(input, init) {
  let url = '';
  try {
    if (typeof input === 'string') url = input;
    else if (input instanceof URL) url = input.href;
    else if (input && typeof input.url === 'string') url = input.url;
  } catch (_) { url = ''; }

  const response = await originalFetch.call(this, input, init);

  try {
    if (!response.ok) return response;

    const isHls = looksLikeHlsRequest(url);
    const isYt  = looksLikeYouTubeDataRequest(url);
    if (!isHls && !isYt) return response;

    if (!contentReady) return response;

    const text = await response.clone().text();

    let result = null;
    if (isHls && isPlaylistText(text)) {
      result = await askContent('PROCESS_TEXT', { url, text, kind: 'hls' });
    } else if (isYt && isLikelyJsonPlayerResponse(text)) {
      result = await askContent('PROCESS_TEXT', { url, text, kind: 'youtube' });
    }

    if (result && result.changed && typeof result.text === 'string') {
      console.debug('[rustadblock] Cleaned response for', url.slice(0, 80));
      return cloneResponseWithText(response, result.text);
    }
  } catch (e) {
    console.debug('[rustadblock] Response filtering skipped:', e);
  }

  return response;
};

// Keep the native toString signature.
try {
  const nativeStr = Function.prototype.toString.call(originalFetch);
  Object.defineProperty(window.fetch, 'toString', {
    value: () => nativeStr,
  });
} catch (_) {}

// ── Initialize ─────────────────────────────────────────────────────────────

(() => {
  blockNotificationPermission();
  blockWindowOpen();

  // YouTube trap: install on any page (harmless elsewhere) so it also covers
  // embedded players before their scripts run.
  trapYouTubePlayerResponse();

  // Tell content.js we're alive; it replies with READY.
  try {
    window.postMessage({ source: MSG_SOURCE, type: 'HELLO' }, '*');
  } catch (_) {}
})();
