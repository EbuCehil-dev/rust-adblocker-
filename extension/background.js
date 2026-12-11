/**
 * background.js — Service Worker (Manifest V3)
 *
 * Responsibilities:
 *  1. Keep ad-block rule set in chrome.storage.local (as Brotli-compressed bytes)
 *  2. Handle declarativeNetRequest rules for pure network-level blocking
 *  3. Expose an IPC channel for content scripts to fetch rule updates
 *  4. Manage extension lifecycle (action icon click, badge)
 *
 * Memory note:
 *  - This file runs in an isolated service worker context.
 *  - It does NOT load the WASM engine itself (that happens in content scripts).
 *  - Peak RAM usage: ~5 MB (just the service worker + chrome API overhead).
 */

// ── Constants ─────────────────────────────────────────────────────────────
const STORAGE_KEY_RULES    = 'rustadblock_rules_brotli';
const STORAGE_KEY_ENABLED  = 'rustadblock_enabled';
const BADGE_ENABLED        = 'ON';
const BADGE_DISABLED       = 'OFF';

// ── Rule set management ──────────────────────────────────────────────────

/**
 * Fetch the rule set from storage.
 *
 * @returns {Promise<Uint8Array|null>} Brotli-compressed rule bytes,
 *          or null if not yet stored.
 */
async function getRulesFromStorage() {
  const data = await chrome.storage.local.get(STORAGE_KEY_RULES);
  const b64 = data[STORAGE_KEY_RULES];
  if (!b64) return null;
  return base64ToUint8Array(b64);
}

/**
 * Store a new rule set into chrome.storage.local.
 *
 * @param {Uint8Array} brotliData  Brotli-compressed rule bytes.
 */
async function storeRules(brotliData) {
  const b64 = uint8ArrayToBase64(brotliData);
  await chrome.storage.local.set({ [STORAGE_KEY_RULES]: b64 });
}

/**
 * Download the latest EasyList + adblock custom filter lists from a CDN
 * and store them (compressed) in local storage.
 *
 * This runs on:
 *  - Extension install
 *  - Every 24 hours (auto-update)
 */
async function updateRuleLists() {
  try {
    const CDN = 'https://raw.githubusercontent.com/easylist/easylist/master/easylist';
    const res  = await fetch(CDN);
    if (!res.ok) throw new Error(`CDN responded ${res.status}`);
    const text = await res.text();

    // In production we would Brotli-compress here using a native module.
    // For the skeleton, we store raw text (will be compressed in the build step).
    const bytes = new TextEncoder().encode(text);
    await storeRules(bytes);

    console.log('[rustadblock] Rule lists updated:', bytes.length, 'bytes');
  } catch (err) {
    console.error('[rustadblock] Rule update failed:', err);
  }
}

// ── declarativeNetRequest (network-level blocking) ───────────────────────

/**
 * Register static declarativeNetRequest rules for known ad/tracker
 * network endpoints. This catches ad requests BEFORE they hit the network,
 * so no JavaScript interception is needed for them.
 *
 * This is the "fast path" — zero JS overhead, handled by the browser kernel.
 */
async function registerDNRRules() {
  const rules = [
    // Doubleclick / Google Ad
    {
      id: 1,
      priority: 10,
      action: { type: 'block' },
      condition: {
        urlFilter: '||googleads.g.doubleclick.net^',
        resourceTypes: ['image', 'script', 'xmlhttprequest', 'media'],
      },
    },
    {
      id: 2,
      priority: 10,
      action: { type: 'block' },
      condition: {
        urlFilter: '||googlesyndication.com^',
        resourceTypes: ['image', 'script', 'xmlhttprequest', 'media'],
      },
    },
    // TikTok / ByteDance ad
    {
      id: 3,
      priority: 10,
      action: { type: 'block' },
      condition: {
        urlFilter: '||ads.pipix.com^',
        resourceTypes: ['image', 'script', 'xmlhttprequest', 'media'],
      },
    },
    // Twitch ad stitching
    {
      id: 4,
      priority: 10,
      action: { type: 'block' },
      condition: {
        urlFilter: '||ad.doubleclick.net^',
        resourceTypes: ['image', 'script', 'xmlhttprequest', 'media'],
      },
    },
    // Generic ad trackers
    {
      id: 5,
      priority: 10,
      action: { type: 'block' },
      condition: {
        urlFilter: '||adservice.google.com^',
        resourceTypes: ['image', 'script', 'xmlhttprequest', 'media'],
      },
    },
    {
      id: 6,
      priority: 10,
      action: { type: 'block' },
      condition: {
        urlFilter: '||facebook.net/ads^',
        resourceTypes: ['image', 'script', 'xmlhttprequest', 'media'],
      },
    },
  ];

  await chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: rules.map(r => r.id),
    addRules: rules,
  });

  console.log('[rustadblock] DNR rules registered:', rules.length);
}

// ── Enabled / Disabled toggle ────────────────────────────────────────────

async function isExtensionEnabled() {
  const data = await chrome.storage.local.get(STORAGE_KEY_ENABLED);
  return data[STORAGE_KEY_ENABLED] !== false; // default: true
}

async function setExtensionEnabled(enabled) {
  await chrome.storage.local.set({ [STORAGE_KEY_ENABLED]: enabled });
  updateBadge(enabled ? BADGE_ENABLED : BADGE_DISABLED, enabled ? '#4CAF50' : '#9E9E9E');

  if (!enabled) {
    // Remove all session DNR rules when disabled.
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [1, 2, 3, 4, 5, 6],
      addRules: [],
    });
  } else {
    await registerDNRRules();
  }
}

async function updateBadge(text, color) {
  try {
    await chrome.action.setBadgeText({ text });
    await chrome.action.setBadgeBackgroundColor({ color });
  } catch (_) { /* service worker may not have a badge in all contexts */ }
}

// ── IPC: content-script → background rule requests ──────────────────────

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  switch (msg.type) {
    case 'GET_RULES_BROTLI':
      getRulesFromStorage().then(rules => {
        // Return as base64 string (WASM bridge decodes it).
        sendResponse(rules ? uint8ArrayToBase64(rules) : null);
      });
      return true; // async

    case 'IS_ENABLED':
      isExtensionEnabled().then(enabled => sendResponse(enabled));
      return true;

    case 'SET_ENABLED':
      setExtensionEnabled(msg.enabled).then(() => sendResponse(true));
      return true;

    case 'UPDATE_RULES':
      updateRuleLists().then(() => sendResponse(true));
      return true;

    default:
      sendResponse(null);
      return false;
  }
});

// ── Lifecycle hooks ──────────────────────────────────────────────────────

chrome.runtime.onInstalled.addListener(async (details) => {
  console.log('[rustadblock] Installed:', details.reason);

  await registerDNRRules();

  if (details.reason === 'install') {
    // First install: download rule lists.
    await updateRuleLists();
  }
});

// Re-register DNR rules on browser restart (session rules are lost).
chrome.runtime.onStartup.addListener(async () => {
  console.log('[rustadblock] Browser started');
  await registerDNRRules();
});

// ── Action icon click ───────────────────────────────────────────────────

chrome.action.onClicked.addListener(async () => {
  const enabled = await isExtensionEnabled();
  await setExtensionEnabled(!enabled);
});

// ── Periodic rule list refresh (every 24 h) ─────────────────────────────

// Note: service workers are ephemeral. This alarm is registered once and
// persisted in chrome.alarms.
if (chrome.alarms) {
  chrome.alarms.create('rustadblock-rule-refresh', {
    periodInMinutes: 24 * 60, // 24 hours
  });

  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === 'rustadblock-rule-refresh') {
      updateRuleLists();
    }
  });
}

// ── Base64 utility functions ─────────────────────────────────────────────

function base64ToUint8Array(b64) {
  const binary = atob(b64);
  const bytes  = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function uint8ArrayToBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}
