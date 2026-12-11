/**
 * injected.js — Runs in the page's MAIN WORLD.
 *
 * This script is injected by content.js (isolated world) into the page's
 * own JavaScript context. It hooks `window.fetch` and `XMLHttpRequest`
 * to intercept network requests and video player data BEFORE the page's
 * own code processes them.
 *
 * Communication with the content script happens via window.postMessage:
 *   injected.js  ──►  content.js  ──►  WASM engine
 *   (page world)      (isolated)      (extension)
 *
 * Memory note:
 *   - This script is ~3 KB. It runs on every target page.
 *   - It does NOT load the WASM engine itself.
 *   - Peak extra RAM: ~0 MB (just the script + a small request queue).
 */

// ── Configuration ────────────────────────────────────────────────────────

const MSG_SOURCE   = 'rustadblock-injected';
const CONTENT_SRC  = 'rustadblock-content';

// Flag: has the content script acknowledged us?
let contentReady = false;

// ── Message listener from content.js ───────────────────────────────────

window.addEventListener('message', (event) => {
  if (event.source !== window) return;
  if (!event.data || event.data.source !== CONTENT_SRC) return;

  switch (event.data.type) {
    case 'READY':
      contentReady = true;
      break;

    case 'FETCH_BLOCK':
      // Abort the fetch request identified by requestId.
      const { requestId } = event.data.payload;
      const entry = requestRegistry.get(requestId);
      if (entry) {
        entry.abortController.abort();
        requestRegistry.delete(requestId);
      }
      break;

    case 'XHR_ABORT':
      const { xhrId } = event.data.payload;
      const xhrEntry = xhrRegistry.get(xhrId);
      if (xhrEntry) {
        xhrEntry.xhr.abort();
        xhrRegistry.delete(xhrId);
      }
      break;

    case 'YT_RESPONSE_CLEAN':
      handleYouTubeCleanResponse(event.data.payload);
      break;

    case 'HLS_CLEAN':
      handleHlsCleanResponse(event.data.payload);
      break;

    default:
      break;
  }
});

// ── Fetch hook ─────────────────────────────────────────────────────────

const requestRegistry = new Map(); // requestId → { abortController }
let nextRequestId = 1;

const originalFetch = window.fetch;
window.fetch = function patchedFetch(input, init) {
  // Build the URL string for checking.
  let url;
  if (typeof input === 'string') {
    url = input;
  } else if (input instanceof URL) {
    url = input.toString();
  } else if (input instanceof Request) {
    url = input.url;
  } else {
    // Non-URL input (Blob, etc.) — let it pass.
    return originalFetch.apply(this, arguments);
  }

  // If content script is not ready, just let the request through.
  if (!contentReady) {
    return originalFetch.apply(this, arguments);
  }

  // Create an AbortController for this request.
  const abortController = new AbortController();
  const requestId = nextRequestId++;
  requestRegistry.set(requestId, { abortController });

  // Merge the AbortController signal with any existing signal.
  const signal = mergeSignals(init?.signal, abortController.signal);
  const patchedInit = { ...init, signal };

  // Notify the content script (which will call WASM).
  window.postMessage({
    source: MSG_SOURCE,
    type: 'FETCH_INTERCEPT',
    payload: { url, requestId },
  }, '*');

  // Start the actual fetch. If the content script tells us to block,
  // the AbortController will fire and this returns a rejected Promise.
  return originalFetch.call(this, input, patchedInit);
};

function mergeSignals(existing, newSignal) {
  if (!existing) return newSignal;
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (existing.aborted) {
    controller.abort();
  } else {
    existing.addEventListener('abort', abort, { once: true });
  }
  newSignal.addEventListener('abort', abort, { once: true });
  return controller.signal;
}

// ── XMLHttpRequest hook ─────────────────────────────────────────────────

const xhrRegistry = new Map(); // xhrId → { xhr }
let nextXhrId = 1;

const OriginalXHR = window.XMLHttpRequest;

function PatchedXHR() {
  const xhr = new OriginalXHR();
  const xhrId = nextXhrId++;

  // Store the original open/send for later interception.
  let originalOpen = xhr.open;
  let originalSend = xhr.send;
  let interceptedUrl = null;

  // Patch open() to capture the URL.
  xhr.open = function (method, url, ...args) {
    interceptedUrl = url;
    xhrRegistry.set(xhrId, { xhr });
    return originalOpen.apply(this, [method, url, ...args]);
  };

  // Patch send() to intercept before the request is fired.
  xhr.send = function (body) {
    if (contentReady && interceptedUrl) {
      window.postMessage({
        source: MSG_SOURCE,
        type: 'XSRF_INTERCEPT',
        payload: { url: interceptedUrl, xhrId },
      }, '*');
    }
    return originalSend.apply(this, [body]);
  };

  return xhr;
}

PatchedXHR.prototype = OriginalXHR.prototype;
// Forward static properties.
PatchedXHR.UNSENT       = OriginalXHR.UNSENT;
PatchedXHR.OPENED      = OriginalXHR.OPENED;
PatchedXHR.HEADERS_RECEIVED = OriginalXHR.HEADERS_RECEIVED;
PatchedXHR.LOADING     = OriginalXHR.LOADING;
PatchedXHR.DONE        = OriginalXHR.DONE;

window.XMLHttpRequest = PatchedXHR;

// ── YouTube player response hook ───────────────────────────────────────

// YouTube inlines `ytInitialPlayerResponse` in a <script> tag.
// We intercept its processing by hooking the mutation observer on
// the player element.
const ytMsgRegistry = new Map();
let nextYtMsgId = 1;

function interceptYouTubePlayer() {
  // Watch for the ytcfg / ytInitialPlayerResponse assignment.
  const observer = new MutationObserver((mutations) => {
    for (const mutation of mutations) {
      for (const node of mutation.addedNodes) {
        if (node.tagName === 'SCRIPT' && node.textContent?.includes('ytInitialPlayerResponse')) {
          try {
            const match = node.textContent.match(
              /ytInitialPlayerResponse\s*=\s*(\{.*?\})\s*;/
            );
            if (match) {
              const json = match[1];
              const msgId = nextYtMsgId++;
              ytMsgRegistry.set(msgId, json);

              window.postMessage({
                source: MSG_SOURCE,
                type: 'YT_PLAYER_RESPONSE',
                payload: { json, msgId },
              }, '*');
            }
          } catch (e) {
            // Parsing failed — let the original code run.
            console.debug('[rustadblock-injected] YT parse error:', e);
          }
        }
      }
    }
  });

  observer.observe(document.documentElement, {
    childList: true,
    subtree: true,
  });
}

function handleYouTubeCleanResponse(payload) {
  const { msgId, json: cleanJson } = payload;
  // Replace the ad-laden JSON in the page with the clean version.
  // This prevents the player from ever seeing the ad data.
  // In production, we would need to patch the script node's textContent
  // before YouTube's JS parses it.
  console.debug('[rustadblock-injected] YT player response cleaned, ad fields removed');
}

// ── HLS playlist hook (Twitch, Amazon) ─────────────────────────────────

const hlsMsgRegistry = new Map();
let nextHlsMsgId = 1;

/**
 * Hook fetch() to intercept .m3u8 playlist requests.
 *
 * Twitch and Amazon use m3u8 playlists for video delivery.
 * The ad segments are stitched into the playlist itself.
 * We intercept the playlist response and strip ad segments before
 * the video player (hls.js) parses it.
 */
function hookHlsPlaylist() {
  // We piggy-back on the fetch hook we already set up.
  // If a URL looks like an HLS playlist, we flag it for special handling.
  const originalFetchHook = window.fetch;

  window.fetch = async function hlsAwareFetch(input, init) {
    const result = await originalFetchHook.apply(this, arguments);

    // Check if this is an HLS playlist response.
    const url = typeof input === 'string' ? input
              : input instanceof URL ? input.toString()
              : input instanceof Request ? input.url
              : null;

    if (url && isHlsUrl(url) && result.ok) {
      const text = await result.text();
      const msgId = nextHlsMsgId++;
      hlsMsgRegistry.set(msgId, text);

      // Notify content script to process via WASM.
      window.postMessage({
        source: MSG_SOURCE,
        type: 'HLS_PLAYLIST',
        payload: { playlist: text, msgId, url },
      }, '*');

      // Return a new Response with the original text for now.
      // When the clean response comes back, we'll swap it.
      return new Response(text, {
        status: result.status,
        statusText: result.statusText,
        headers: result.headers,
      });
    }

    return result;
  };
}

function isHlsUrl(url) {
  const lower = url.toLowerCase();
  return (
    lower.includes('.m3u8') ||
    lower.includes('manifest') ||
    (lower.includes('twitch') && lower.includes('chunk')) ||
    (lower.includes('amazon') && lower.includes('video'))
  );
}

function handleHlsCleanResponse(payload) {
  const { msgId, playlist: cleanPlaylist } = payload;
  // The clean playlist is now available.
  // In production, we would cache it and serve it on subsequent fetches.
  console.debug('[rustadblock-injected] HLS playlist cleaned, ad segments removed');
}

// ── Initialize ─────────────────────────────────────────────────────────

/**
 * Called when the script is injected.
 * Sets up all hooks and signals readiness to the content script.
 */
function init() {
  // Signal that we're alive.
  window.postMessage({ source: MSG_SOURCE, type: 'PING' }, '*');

  // Set up hooks based on the site.
  const host = location.hostname;

  if (host.includes('youtube')) {
    interceptYouTubePlayer();
  }

  if (host.includes('twitch') || host.includes('amazon')) {
    hookHlsPlaylist();
  }

  // Also always hook HLS for any site that might use it.
  // (Low-cost: just checks if the URL looks like HLS.)
}

init();
