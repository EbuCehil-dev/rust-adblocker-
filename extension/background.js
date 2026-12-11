/**
 * background.js — Service Worker (Manifest V3)
 *
 * Responsibilities:
 *  1. Fetch EasyList + EasyList Turkish → convert to DNR dynamic rules
 *  2. Store generic + per-domain cosmetic CSS for content.js injection
 *  3. Handle enable/disable toggle (removes/restores DNR rules)
 *  4. Persist raw rule text; refresh every 24 h
 *
 * Memory note:
 *  - Service worker is event-driven; Chrome suspends it when idle.
 *  - Peak RAM ~20-40 MB during rule parsing (a few hundred ms), then released.
 */

// ── Constants ─────────────────────────────────────────────────────────────
const STORAGE_KEY_RULES    = 'rustadblock_rules_text';   // raw filter text
const STORAGE_KEY_ENABLED  = 'rustadblock_enabled';
const STORAGE_KEY_COSMETIC = 'rustadblock_cosmetcss';    // generic CSS
const STORAGE_KEY_DOM_CSS  = 'rustadblock_domain_css';   // {host: [selectors]}
const BADGE_ENABLED        = 'ON';
const BADGE_DISABLED       = 'OFF';

// MV3 allows 30,000 dynamic rules (Chrome 111). Stay safely below.
const MAX_DYNAMIC_RULES = 29000;

// Dynamic rule IDs live in their own range so session/static IDs never clash.
const DNR_ID_BASE = 10000;

// ── Rule list fetching ─────────────────────────────────────────────────────

const EASYLIST_URL    = 'https://easylist.to/easylist/easylist.txt';
const EASYLIST_TR_URL = 'https://easylist.to/easylist/easylistturkish.txt';

async function fetchRuleLists() {
  const rules = [];
  try {
    const res = await fetch(EASYLIST_URL);
    if (res.ok) rules.push(await res.text());
  } catch (e) { console.error('[rustadblock] Failed to fetch EasyList:', e); }
  try {
    const res = await fetch(EASYLIST_TR_URL);
    if (res.ok) rules.push(await res.text());
  } catch (e) { console.error('[rustadblock] Failed to fetch EasyList-TR:', e); }
  return rules.join('\n');
}

// ── EasyList → DNR conversion ──────────────────────────────────────────────

// EasyList type option → DNR resource types
const TYPE_OPTION_MAP = {
  'script':          ['script'],
  'image':           ['image'],
  'stylesheet':      ['stylesheet'],
  'css':             ['stylesheet'],
  'media':           ['media'],
  'xmlhttprequest':  ['xmlhttprequest'],
  'xhr':             ['xmlhttprequest'],
  'object':          ['object'],
  'subdocument':     ['sub_frame'],
  'frame':           ['sub_frame'],
  'font':            ['font'],
  'ping':            ['ping'],
  'websocket':       ['websocket'],
  'other':           ['other'],
  'document':        ['main_frame', 'sub_frame'],
  'all':             ['main_frame', 'sub_frame', 'script', 'image', 'stylesheet',
                      'xmlhttprequest', 'media', 'font', 'object', 'ping',
                      'websocket', 'other'],
};

// Resource types used when a rule has no type options.
const DEFAULT_TYPES_HOST_ANCHORED = ['script', 'image', 'stylesheet', 'sub_frame',
  'xmlhttprequest', 'media', 'font', 'object', 'ping', 'websocket', 'other',
  'main_frame'];
const DEFAULT_TYPES_GENERIC = DEFAULT_TYPES_HOST_ANCHORED.filter(t => t !== 'main_frame');

// Option prefixes that make a rule unusable for plain DNR blocking.
const SKIP_OPTION_PREFIXES = [
  'popup', 'elemhide', 'generichide', 'ghide', 'jsinject', 'ehide',
  'domain=', '~domain=', 'domain~', 'dnstype=', 'dnsrewrite=',
  'redirect=', 'rewrite=', 'replace=', 'csp=', 'badfilter',
  'match-case', '~third-party', '~match-case',
];

// Options we understand and can act on (or deliberately ignore).
const KNOWN_PLAIN_OPTIONS = new Set([
  'third-party', 'first-party', 'match-case', '~third-party', '~first-party',
]);

function fullTypeSet() {
  return new Set(['main_frame', 'sub_frame', 'script', 'image', 'stylesheet',
    'xmlhttprequest', 'media', 'font', 'object', 'ping', 'websocket', 'other']);
}

/**
 * Parse the $options part of an EasyList filter.
 * @returns {{skip:boolean, types:Set<string>|null, allKnown:boolean}}
 *   types=null means "use default"; allKnown=false means at least one option
 *   was unrecognized — the caller should treat the whole line as a literal
 *   pattern (a `$` in a URL is common: price lists, query strings).
 */
function parseOptions(opts) {
  if (!opts) return { skip: false, types: null, allKnown: true };

  const parts = opts.split(',').map(p => p.trim().toLowerCase()).filter(Boolean);
  let types = null;
  let allKnown = true;

  for (const part of parts) {
    // Domain-restricted rules need page context → skip.
    if (part.startsWith('domain=') || part.startsWith('domain~') ||
        part.startsWith('~domain=')) {
      return { skip: true, types, allKnown: false };
    }

    // Negated types: start from full set and remove.
    if (part.startsWith('~') && TYPE_OPTION_MAP[part.slice(1)]) {
      if (!types) types = fullTypeSet();
      for (const t of TYPE_OPTION_MAP[part.slice(1)]) types.delete(t);
      continue;
    }

    // Any unsupported option → skip whole rule.
    if (SKIP_OPTION_PREFIXES.some(p => part.startsWith(p))) {
      return { skip: true, types, allKnown: false };
    }

    // Positive type options: accumulate (union is safer against over-blocking
    // than intersecting for multiple type options).
    if (TYPE_OPTION_MAP[part]) {
      if (!types) types = new Set();
      for (const t of TYPE_OPTION_MAP[part]) types.add(t);
      continue;
    }

    // 'third-party', 'match-case', … → harmless, ignore.
    if (KNOWN_PLAIN_OPTIONS.has(part)) continue;

    // Unrecognized token — not a valid option list. The caller will treat
    // the whole line as a URL pattern containing a literal '$'.
    allKnown = false;
  }

  return { skip: false, types, allKnown };
}

/**
 * Convert an EasyList network filter (pattern part only) into a DNR urlFilter.
 *
 * DNR urlFilter syntax is Adblock-like already:
 *   ||  host anchor      ^  separator char      *  wildcard      |  hard anchor
 * The only conversion needed is escaping literal `$` as `$$`.
 */
function buildUrlFilter(pattern) {
  // Replacement must be a function: '$$' inside a plain replacement string
  // would be interpreted as "one literal $", making this a no-op.
  return pattern.replace(/\$/g, () => '$$');
}

// Cosmetic selectors that Chrome CSS cannot handle.
const BAD_SELECTOR_TOKENS = [
  ':style(', ':remove(', ':has-text(', ':matches-path(', '-abp-',
  ':watch-anim', '$',
];

function selectorUsable(sel) {
  if (!sel || sel.startsWith('^')) return false;      // HTML filter rule (##^…)
  if (sel.includes('{') || sel.includes('}')) return false;
  const lower = sel.toLowerCase();
  return !BAD_SELECTOR_TOKENS.some(t => lower.includes(t));
}

// Domain-specific cosmetic markers, checked in order (exceptions first).
//   example.com##sel   → apply
//   example.com#@#sel  → exception, skip
//   example.com#$#sel  → CSS-injection syntax, skip
//   example.com#?#sel  → adblock-specific syntax, skip
const RE_DOMAIN_COSMETIC = /^([a-z0-9.\-~*,]+?)##\s*(.+)$/i;
const RE_DOMAIN_EXCEPTION = /^[a-z0-9.\-~*,]+?#@#/i;
const RE_DOMAIN_CSS_INJECT = /^[a-z0-9.\-~*,]+?#\$(#|@#)/i;
const RE_DOMAIN_SPECIFIC_SYNTAX = /^[a-z0-9.\-~*,]+?#(\?|@\$)/;

/**
 * Parse a combined EasyList/EasyListTurkish text into:
 *   - DNR dynamic network rules (capped at MAX_DYNAMIC_RULES)
 *   - generic cosmetic CSS
 *   - per-domain cosmetic selector map
 */
function parseEasyList(text) {
  const dynamicRules = [];
  const genericSelectors = [];
  const domainSelectors = new Map(); // host → Set<selectors>
  const seen = new Set();
  let id = DNR_ID_BASE;

  for (let line of text.split('\n')) {
    line = line.trim();
    if (!line) continue;

    const c0 = line[0];
    if (c0 === '!' || c0 === '[') continue;          // comments / headers
    if (line.startsWith('@@')) continue;             // whitelist exceptions

    // Pure generic cosmetics: ##sel (apply), #@#/#?#/#$# (skip)
    if (line.startsWith('##')) {
      const sel = line.slice(2);
      if (selectorUsable(sel)) genericSelectors.push(sel);
      continue;
    }
    if (line.startsWith('#@#') || line.startsWith('#?#') ||
        line.startsWith('#$#') || line.startsWith('#@#$#')) {
      continue;
    }

    // Domain-specific cosmetics: example.com##sel — collect per host.
    // Exceptions and adblock-specific syntaxes first.
    if (RE_DOMAIN_EXCEPTION.test(line) ||
        RE_DOMAIN_CSS_INJECT.test(line) ||
        RE_DOMAIN_SPECIFIC_SYNTAX.test(line)) {
      continue;
    }
    const dm = line.match(RE_DOMAIN_COSMETIC);
    if (dm) {
      const hosts = dm[1].split(',').map(h => h.trim()).filter(Boolean);
      const sel = dm[2].trim();
      if (!selectorUsable(sel)) continue;
      const positives = hosts.filter(h => !h.startsWith('~'));
      if (positives.length !== hosts.length) continue; // has exceptions → skip
      for (const host of positives) {
        if (!domainSelectors.has(host)) domainSelectors.set(host, new Set());
        domainSelectors.get(host).add(sel);
      }
      continue;
    }

    // ── Network rule ──
    // Regex filters ( /…/ ) are not supported by urlFilter → skip.
    if (line.length > 2 && line.startsWith('/') && line.endsWith('/')) continue;

    const optIdx = line.indexOf('$');
    const patternCandidate = optIdx >= 0 ? line.slice(0, optIdx).trim() : line;
    const opts             = optIdx >= 0 ? line.slice(optIdx + 1) : '';

    if (!patternCandidate) continue;

    const { skip, types, allKnown } = parseOptions(opts);
    if (skip) continue;

    // The text after '$' was not a valid option list → it's a literal '$'
    // inside the URL pattern (e.g. "price$4ad"). Use the whole line instead.
    const pattern = allKnown ? patternCandidate : line;

    const isHostAnchored = pattern.startsWith('||');
    let resourceTypes;
    if (types && types.size > 0) {
      // Never let generic patterns block top-level navigations.
      resourceTypes = [...types];
      if (!isHostAnchored) resourceTypes = resourceTypes.filter(t => t !== 'main_frame');
      if (resourceTypes.length === 0) continue;
    } else {
      resourceTypes = isHostAnchored ? DEFAULT_TYPES_HOST_ANCHORED : DEFAULT_TYPES_GENERIC;
    }

    const urlFilter = buildUrlFilter(pattern);
    if (!urlFilter) continue;

    const key = urlFilter + '\u0000' + resourceTypes.join(',');
    if (seen.has(key)) continue;
    seen.add(key);

    if (dynamicRules.length >= MAX_DYNAMIC_RULES) continue; // keep counting? no — cheap exit below
    dynamicRules.push({
      id: id++,
      priority: 1,
      action: { type: 'block' },
      condition: { urlFilter, resourceTypes },
    });

    if (dynamicRules.length >= MAX_DYNAMIC_RULES) {
      console.warn('[rustadblock] DNR rule cap reached at', MAX_DYNAMIC_RULES);
      break;
    }
  }

  const genericCss = genericSelectors
    .map(sel => `${sel}{display:none !important;}`)
    .join('\n');

  const domainCss = {};
  for (const [host, sels] of domainSelectors) {
    domainCss[host] = [...sels];
  }

  return { dynamicRules, genericCss, domainCss };
}

// ── Rule storage ───────────────────────────────────────────────────────────

async function storeRulesText(text) {
  await chrome.storage.local.set({ [STORAGE_KEY_RULES]: text });
}

async function getRulesTextFromStorage() {
  const data = await chrome.storage.local.get(STORAGE_KEY_RULES);
  return data[STORAGE_KEY_RULES] || '';
}

async function storeCosmetic(cssText) {
  await chrome.storage.local.set({ [STORAGE_KEY_COSMETIC]: cssText });
}

async function getGenericCosmetic() {
  const data = await chrome.storage.local.get(STORAGE_KEY_COSMETIC);
  return data[STORAGE_KEY_COSMETIC] || '';
}

async function storeDomainCosmetic(map) {
  await chrome.storage.local.set({ [STORAGE_KEY_DOM_CSS]: map });
}

async function getDomainCosmetic() {
  const data = await chrome.storage.local.get(STORAGE_KEY_DOM_CSS);
  return data[STORAGE_KEY_DOM_CSS] || {};
}

/** Build combined CSS for a page hostname (generic + matching domain rules). */
async function buildCosmeticCssForHost(host) {
  const generic = await getGenericCosmetic();
  if (!host) return generic;

  const map = await getDomainCosmetic();
  const parts = generic ? [generic] : [];
  const hostLower = host.toLowerCase().replace(/^www\./, '');

  for (const [domain, selectors] of Object.entries(map)) {
    const d = domain.toLowerCase().replace(/^www\./, '');
    if (hostLower === d || hostLower.endsWith('.' + d)) {
      parts.push(selectors.map(sel => `${sel}{display:none !important;}`).join('\n'));
    }
  }
  return parts.join('\n');
}

// ── DNR application ────────────────────────────────────────────────────────

async function removeAllDynamicRules() {
  try {
    const { rules } = await chrome.declarativeNetRequest.getDynamicRules();
    if (rules.length === 0) return;
    await chrome.declarativeNetRequest.updateDynamicRules({
      removeRuleIds: rules.map(r => r.id),
      addRules: [],
    });
  } catch (e) {
    console.error('[rustadblock] Failed to remove dynamic rules:', e);
  }
}

async function applyDynamicRules(rules) {
  await removeAllDynamicRules();
  if (rules.length === 0) return;
  // Chunked adds keep each IPC message small.
  const CHUNK = 5000;
  for (let i = 0; i < rules.length; i += CHUNK) {
    await chrome.declarativeNetRequest.updateDynamicRules({
      removeRuleIds: [],
      addRules: rules.slice(i, i + CHUNK),
    });
  }
}

// ── Update / rebuild pipelines ─────────────────────────────────────────────

async function rebuildFromText(text) {
  const { dynamicRules, genericCss, domainCss } = parseEasyList(text);
  console.log(`[rustadblock] Parsed ${dynamicRules.length} DNR rules, ` +
    `${Object.keys(domainCss).length} domain cosmetic hosts`);

  await storeRulesText(text);
  await storeCosmetic(genericCss);
  await storeDomainCosmetic(domainCss);

  if (await isExtensionEnabled()) {
    await applyDynamicRules(dynamicRules);
    console.log('[rustadblock] DNR dynamic rules applied:', dynamicRules.length);
  } else {
    console.log('[rustadblock] Extension disabled — rules stored but not applied');
  }
}

/** Download fresh lists from the network and apply. */
async function updateRuleLists() {
  console.log('[rustadblock] Fetching rule lists...');
  const text = await fetchRuleLists();
  if (!text) {
    console.error('[rustadblock] No rule lists downloaded');
    return false;
  }
  await rebuildFromText(text);
  return true;
}

/** Re-parse the stored filter text (no network) and apply. */
async function applyStoredRules() {
  const text = await getRulesTextFromStorage();
  if (!text) return false;
  await rebuildFromText(text);
  return true;
}

// ── Static (session) rules for video-ad hot spots ──────────────────────────

const STATIC_DNR_RULES = [
  { id: 1,  priority: 10, action: { type: 'block' }, condition: { urlFilter: '||twitchtokencentral.tts.twitch.tv^', resourceTypes: ['xmlhttprequest', 'media'] } },
  { id: 2,  priority: 10, action: { type: 'block' }, condition: { urlFilter: '||pubsub.edge.twitch.tv^', resourceTypes: ['xmlhttprequest'] } },
  { id: 3,  priority: 10, action: { type: 'block' }, condition: { urlFilter: '||ads.live.twitch.tv^', resourceTypes: ['media', 'xmlhttprequest', 'main_frame'] } },
  { id: 4,  priority: 10, action: { type: 'block' }, condition: { urlFilter: '||tts.twitch.tv^', resourceTypes: ['media'] } },
  { id: 5,  priority: 10, action: { type: 'block' }, condition: { urlFilter: '||googleads.g.doubleclick.net^', resourceTypes: ['image', 'script', 'xmlhttprequest', 'media', 'main_frame', 'sub_frame'] } },
  { id: 6,  priority: 10, action: { type: 'block' }, condition: { urlFilter: '||googlesyndication.com^', resourceTypes: ['image', 'script', 'xmlhttprequest', 'media', 'sub_frame'] } },
  { id: 7,  priority: 10, action: { type: 'block' }, condition: { urlFilter: '||ad.doubleclick.net^', resourceTypes: ['image', 'script', 'xmlhttprequest', 'media', 'main_frame', 'sub_frame'] } },
  { id: 8,  priority: 10, action: { type: 'block' }, condition: { urlFilter: '||pagead2.googlesyndication.com/pagead/js^', resourceTypes: ['script', 'xmlhttprequest'] } },
  { id: 9,  priority: 10, action: { type: 'block' }, condition: { urlFilter: '||static.doubleclick.net^', resourceTypes: ['script', 'xmlhttprequest', 'media', 'sub_frame'] } },
  { id: 10, priority: 10, action: { type: 'block' }, condition: { urlFilter: '||ade.googlesyndication.com^', resourceTypes: ['script', 'xmlhttprequest', 'media', 'sub_frame'] } },
];

async function registerStaticRules() {
  try {
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: STATIC_DNR_RULES.map(r => r.id),
      addRules: STATIC_DNR_RULES,
    });
    console.log('[rustadblock] Static DNR session rules registered:', STATIC_DNR_RULES.length);
  } catch (e) {
    console.error('[rustadblock] Failed to register static rules:', e);
  }
}

async function removeStaticRules() {
  try {
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: STATIC_DNR_RULES.map(r => r.id),
      addRules: [],
    });
  } catch (_) {}
}

// ── Enable/Disable toggle ──────────────────────────────────────────────────

async function isExtensionEnabled() {
  const data = await chrome.storage.local.get(STORAGE_KEY_ENABLED);
  return data[STORAGE_KEY_ENABLED] !== false;
}

async function setExtensionEnabled(enabled) {
  await chrome.storage.local.set({ [STORAGE_KEY_ENABLED]: enabled });
  await updateBadge(enabled ? BADGE_ENABLED : BADGE_DISABLED,
                    enabled ? '#4CAF50' : '#9E9E9E');

  if (enabled) {
    await registerStaticRules();
    await applyStoredRules();
  } else {
    await removeStaticRules();
    await removeAllDynamicRules();
    console.log('[rustadblock] Extension disabled — all DNR rules removed');
  }
}

async function updateBadge(text, color) {
  try {
    await chrome.action.setBadgeText({ text });
    await chrome.action.setBadgeBackgroundColor({ color });
  } catch (_) {}
}

// ── IPC: content-script → background ───────────────────────────────────────

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  switch (msg.type) {
    case 'GET_RULES_TEXT':
      getRulesTextFromStorage().then(sendResponse);
      return true;

    case 'GET_COSMETIC_CSS':
      buildCosmeticCssForHost(msg.host || '').then(sendResponse);
      return true;

    case 'IS_ENABLED':
      isExtensionEnabled().then(sendResponse);
      return true;

    case 'SET_ENABLED':
      setExtensionEnabled(msg.enabled).then(() => sendResponse(true));
      return true;

    case 'UPDATE_RULES':
      updateRuleLists().then(ok => sendResponse(ok));
      return true;

    default:
      return false;
  }
});

// ── Lifecycle hooks ────────────────────────────────────────────────────────

chrome.runtime.onInstalled.addListener(async (details) => {
  console.log('[rustadblock] Installed:', details.reason);
  await registerStaticRules();
  if (details.reason === 'install' || details.reason === 'update') {
    await updateRuleLists();
  }
  const enabled = await isExtensionEnabled();
  updateBadge(enabled ? BADGE_ENABLED : BADGE_DISABLED,
              enabled ? '#4CAF50' : '#9E9E9E');
});

chrome.runtime.onStartup.addListener(async () => {
  console.log('[rustadblock] Browser started');
  const enabled = await isExtensionEnabled();
  if (!enabled) {
    // Dynamic rules persist across restarts — clear them if disabled.
    await removeAllDynamicRules();
  }
  updateBadge(enabled ? BADGE_ENABLED : BADGE_DISABLED,
              enabled ? '#4CAF50' : '#9E9E9E');
});

// ── Action icon click ──────────────────────────────────────────────────────

chrome.action.onClicked.addListener(async () => {
  const enabled = await isExtensionEnabled();
  await setExtensionEnabled(!enabled);
});

// ── Periodic rule list refresh (every 24 h) ────────────────────────────────

chrome.alarms.create('rustadblock-rule-refresh', { periodInMinutes: 24 * 60 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'rustadblock-rule-refresh') {
    console.log('[rustadblock] Periodic refresh triggered');
    updateRuleLists();
  }
});

// ── Initialize on service-worker boot ──────────────────────────────────────

(async () => {
  await registerStaticRules();
  // Dynamic rules persist across SW restarts, but after a disable→quit they
  // are gone; re-apply from stored text so a re-enable isn't required.
  await applyStoredRules();
  const enabled = await isExtensionEnabled();
  updateBadge(enabled ? BADGE_ENABLED : BADGE_DISABLED,
              enabled ? '#4CAF50' : '#9E9E9E');
})();
