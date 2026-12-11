#!/usr/bin/env node
/**
 * Extension static + logic tests.
 *
 * 1. File/manifest sanity
 * 2. parseEasyList() unit tests (background.js loaded in a VM with a stubbed
 *    chrome API — validates the DNR conversion pipeline end-to-end)
 * 3. Cross-file protocol checks (injected.js must never touch chrome.*)
 */

import { readFileSync, existsSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import vm from 'vm';

const __dirname = dirname(fileURLToPath(import.meta.url));
const EXT_DIR = join(__dirname, 'extension');

let passed = 0;
let failed = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    console.log(`  OK  ${name}`);
    passed++;
  } catch (e) {
    console.log(`  FAIL ${name}: ${e.message}`);
    failed++;
    failures.push(name);
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg || 'assertion failed');
}

// ── Load background.js in a sandbox ────────────────────────────────────────

function loadBackground() {
  const code = readFileSync(join(EXT_DIR, 'background.js'), 'utf8');
  const sandbox = {
    console: { log: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    setTimeout, clearTimeout,
    TextEncoder, TextDecoder,
    fetch: async () => ({ ok: false }),
    chrome: {
      storage: { local: { get: async () => ({}), set: async () => {} } },
      declarativeNetRequest: {
        getDynamicRules: async () => ({ rules: [] }),
        updateDynamicRules: async () => {},
        updateSessionRules: async () => {},
      },
      runtime: {
        onInstalled: { addListener: () => {} },
        onStartup: { addListener: () => {} },
        onMessage: { addListener: () => {} },
      },
      action: {
        setBadgeText: async () => {},
        setBadgeBackgroundColor: async () => {},
        onClicked: { addListener: () => {} },
      },
      alarms: { create: () => {}, onAlarm: { addListener: () => {} } },
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: 'background.js' });
  return sandbox;
}

// ── 1. Files & manifest ────────────────────────────────────────────────────

console.log('\n[1] Files & manifest');

const required = [
  'manifest.json', 'background.js', 'content.js', 'injected.js',
  'options.html', 'options.js',
  'assets/adblock_engine.js', 'assets/adblock_engine_bg.wasm',
  'assets/icon16.png', 'assets/icon48.png', 'assets/icon128.png',
];

test('all required files exist', () => {
  const missing = required.filter((f) => !existsSync(join(EXT_DIR, f)));
  assert(missing.length === 0, `missing: ${missing.join(', ')}`);
});

const manifest = JSON.parse(readFileSync(join(EXT_DIR, 'manifest.json'), 'utf8'));

test('manifest version is 0.2.0', () => {
  assert(manifest.version === '0.2.0', `got ${manifest.version}`);
});

test('manifest runs injected.js in MAIN world', () => {
  const main = manifest.content_scripts.find((cs) => cs.js.includes('injected.js'));
  assert(main, 'injected.js not in content_scripts');
  assert(main.world === 'MAIN', 'injected.js world is not MAIN');
});

test('manifest runs content.js on all urls', () => {
  const cs = manifest.content_scripts.find((c) => c.js.includes('content.js'));
  assert(cs && cs.matches.includes('<all_urls>'), 'content.js not <all_urls>');
});

test('manifest exposes WASM as web_accessible_resources', () => {
  const war = manifest.web_accessible_resources?.[0]?.resources || [];
  assert(war.includes('assets/adblock_engine.js'), 'glue not accessible');
  assert(war.includes('assets/adblock_engine_bg.wasm'), 'wasm not accessible');
});

test('manifest minimum_chrome_version >= 111 (MAIN world support)', () => {
  const v = parseInt(manifest.minimum_chrome_version, 10);
  assert(v >= 111, `got ${manifest.minimum_chrome_version}`);
});

test('icons are real images (>200 bytes)', () => {
  for (const f of ['icon16.png', 'icon48.png', 'icon128.png']) {
    const size = readFileSync(join(EXT_DIR, 'assets', f)).length;
    assert(size > 200, `${f} is only ${size} bytes (placeholder?)`);
  }
});

// ── 2. parseEasyList unit tests ────────────────────────────────────────────

console.log('\n[2] parseEasyList (background.js in VM sandbox)');

const bg = loadBackground();
assert(typeof bg.parseEasyList === 'function', 'parseEasyList not exported');

test('host-anchored rule becomes DNR rule without https:// prefix', () => {
  const { dynamicRules } = bg.parseEasyList('||doubleclick.net^');
  assert(dynamicRules.length === 1, `expected 1 rule, got ${dynamicRules.length}`);
  const r = dynamicRules[0];
  assert(r.condition.urlFilter === '||doubleclick.net^', `urlFilter=${r.condition.urlFilter}`);
  assert(!r.condition.urlFilter.includes('https://'), 'urlFilter must not contain https://');
  assert(r.action.type === 'block', 'action must block');
});

test('host-anchored rules include main_frame (popup/new-tab blocking)', () => {
  const { dynamicRules } = bg.parseEasyList('||doubleclick.net^');
  assert(dynamicRules[0].condition.resourceTypes.includes('main_frame'),
    'main_frame missing');
});

test('generic (unanchored) rules never block main_frame', () => {
  const { dynamicRules } = bg.parseEasyList('some-ad-network');
  assert(dynamicRules.length === 1, `expected 1, got ${dynamicRules.length}`);
  assert(!dynamicRules[0].condition.resourceTypes.includes('main_frame'),
    'generic rule must not block main_frame');
});

test('type options map to valid DNR resource types', () => {
  const { dynamicRules } = bg.parseEasyList('||ads.example.com^$script,image');
  assert(dynamicRules.length === 1, `expected 1, got ${dynamicRules.length}`);
  const types = dynamicRules[0].condition.resourceTypes;
  assert(types.includes('script') && types.includes('image'), `types=${types}`);
  assert(types.length === 2, 'should only have script+image');
});

test('popup option rules are skipped', () => {
  const { dynamicRules } = bg.parseEasyList('banner$popup');
  assert(dynamicRules.length === 0, 'popup rule must be skipped');
});

test('domain-restricted rules are skipped', () => {
  const { dynamicRules } = bg.parseEasyList('||ad.com^$domain=example.com');
  assert(dynamicRules.length === 0, 'domain rule must be skipped');
});

test('regex filters are skipped', () => {
  const { dynamicRules } = bg.parseEasyList('/banner[0-9]+\\.gif/');
  assert(dynamicRules.length === 0, 'regex rule must be skipped');
});

test('whitelist exceptions are skipped', () => {
  const { dynamicRules } = bg.parseEasyList('@@||good.example.com^');
  assert(dynamicRules.length === 0, 'exception must be skipped');
});

test('literal $ in patterns is escaped as $$', () => {
  const { dynamicRules } = bg.parseEasyList('price$4ad');
  assert(dynamicRules.length === 1, `expected 1, got ${dynamicRules.length}`);
  assert(dynamicRules[0].condition.urlFilter === 'price$$4ad',
    `expected price$$4ad, got ${dynamicRules[0].condition.urlFilter}`);
});

test('no invalid resource types anywhere (document/media fixed)', () => {
  const VALID = new Set(['main_frame', 'sub_frame', 'stylesheet', 'script',
    'image', 'font', 'object', 'xmlhttprequest', 'ping', 'csp_report',
    'media', 'websocket', 'webtransport', 'webbundle', 'other']);
  const sample = [
    '||doubleclick.net^', 'banner.jpg', '||x.com^$script',
    '||y.com^$document', '||z.com^$subdocument', '||w.com^$websocket',
    '||v.com^$ping', '||u.com^$other', '||t.com^$media',
    '||s.com^$xmlhttprequest', '||r.com^$stylesheet', '||q.com^$font',
    '||p.com^$object',
  ].join('\n');
  const { dynamicRules } = bg.parseEasyList(sample);
  assert(dynamicRules.length >= 5, `expected several rules, got ${dynamicRules.length}`);
  for (const r of dynamicRules) {
    for (const t of r.condition.resourceTypes) {
      assert(VALID.has(t), `invalid resource type "${t}" in rule ${r.id}`);
    }
    assert(r.condition.resourceTypes.length > 0, `empty resourceTypes in rule ${r.id}`);
  }
});

test('generic cosmetic rules become CSS', () => {
  const { genericCss } = bg.parseEasyList('##.generic-ad\n###top-banner');
  assert(genericCss.includes('.generic-ad{display:none !important;}'), genericCss);
  assert(genericCss.includes('#top-banner{display:none !important;}'), genericCss);
});

test('domain cosmetic rules collected per host', () => {
  const { domainCss, dynamicRules } =
    bg.parseEasyList('example.com##.domain-ad\nother.org##.also-ad');
  assert(dynamicRules.length === 0, 'domain cosmetics must not become DNR rules');
  assert(Array.isArray(domainCss['example.com']) &&
    domainCss['example.com'].includes('.domain-ad'), JSON.stringify(domainCss));
  assert(Array.isArray(domainCss['other.org']), JSON.stringify(domainCss));
});

test('domain cosmetic exceptions (@@) are not applied', () => {
  const { domainCss } = bg.parseEasyList('example.com#@#.keep-me');
  assert(!domainCss['example.com'], 'exception leaked into domain CSS');
});

test('adblock-specific selectors are filtered out', () => {
  const { genericCss, domainCss } = bg.parseEasyList(
    '##div:has-text(banner)\n##div:style(color:red)\nexample.com##div:-abp-has(x)');
  assert(!genericCss.includes(':has-text') && !genericCss.includes(':style'), genericCss);
  assert(!JSON.stringify(domainCss).includes('-abp-'), 'abp selector leaked');
});

test('rule cap enforced at 29000', () => {
  const lines = [];
  for (let i = 0; i < 30000; i++) lines.push(`||unique-ad-host-${i}.example^`);
  const { dynamicRules } = bg.parseEasyList(lines.join('\n'));
  assert(dynamicRules.length === 29000, `expected 29000, got ${dynamicRules.length}`);
  // IDs stay in the dedicated range
  assert(dynamicRules[0].id >= 10000, 'IDs must start at DNR_ID_BASE');
});

test('real EasyList-style rules produce sane DNR rules', () => {
  const sample = [
    '-ad-300x250.',
    '||adnxs.com^',
    '||pubmatic.com^$third-party',
    '||ads.rubiconproject.com^',
    'doubleclick.net/instream/',
  ].join('\n');
  const { dynamicRules } = bg.parseEasyList(sample);
  assert(dynamicRules.length === 5, `expected 5, got ${dynamicRules.length}`);
  const urlFilters = dynamicRules.map((r) => r.condition.urlFilter);
  assert(urlFilters.includes('||adnxs.com^'), urlFilters.join(' | '));
  assert(urlFilters.includes('-ad-300x250.'), urlFilters.join(' | '));
});

// ── 3. Cross-file protocol ─────────────────────────────────────────────────

console.log('\n[3] Cross-file protocol');

const injectedCode = readFileSync(join(EXT_DIR, 'injected.js'), 'utf8');
const contentCode = readFileSync(join(EXT_DIR, 'content.js'), 'utf8');

test('injected.js never references chrome.* in code (MAIN world has none)', () => {
  // Strip comments so documentation mentions don't count — only real code.
  const codeOnly = injectedCode
    .replace(/\/\*[\s\S]*?\*\//g, '')   // block comments
    .replace(/^\s*\/\/.*$/gm, '')       // line comments
    .replace(/'[^']*'/g, "''")          // string literals
    .replace(/"[^"]*"/g, '""');
  const matches = codeOnly.match(/\bchrome\s*\./g);
  assert(!matches, `found chrome.* references in code: ${matches?.length}`);
});

test('injected.js blocks Notification.requestPermission', () => {
  assert(injectedCode.includes('requestPermission'), 'missing requestPermission hook');
  assert(injectedCode.includes("'denied'"), 'must deny');
});

test('injected.js blocks window.open', () => {
  assert(injectedCode.includes('window.open ='), 'missing window.open hook');
});

test('injected.js traps ytInitialPlayerResponse', () => {
  assert(injectedCode.includes('ytInitialPlayerResponse'), 'missing YT trap');
  assert(injectedCode.includes('adPlacements'), 'missing ad field strip');
});

test('injected.js filters HLS + YouTube fetch responses via bridge', () => {
  assert(injectedCode.includes('PROCESS_TEXT'), 'missing PROCESS_TEXT');
  assert(injectedCode.includes('.m3u8'), 'missing HLS detection');
});

test('injected.js can stand down when disabled', () => {
  assert(injectedCode.includes('deactivate'), 'missing deactivate');
});

test('content.js uses module namespace for wasm-pack exports', () => {
  assert(contentCode.includes('engineApi = glueModule'), 'must use module namespace');
  assert(!contentCode.includes('wasmExports = await glueModule.default'),
    'must NOT call wrapped exports off default() result');
});

test('content.js passes page host when requesting cosmetic CSS', () => {
  assert(contentCode.includes("type: 'GET_COSMETIC_CSS', host"), 'missing host');
});

test('background handles GET_COSMETIC_CSS with host', () => {
  const bgCode = readFileSync(join(EXT_DIR, 'background.js'), 'utf8');
  assert(bgCode.includes("case 'GET_COSMETIC_CSS'"), 'missing handler');
  assert(bgCode.includes('buildCosmeticCssForHost'), 'missing host-aware builder');
});

test('content.js bridge answers HELLO/CHECK_URL/PROCESS_TEXT', () => {
  for (const t of ["'HELLO'", "'CHECK_URL'", "'PROCESS_TEXT'"]) {
    assert(contentCode.includes(t), `missing ${t} handling`);
  }
});

test('manifest no longer injects injected.js twice (only MAIN world entry)', () => {
  const injected = manifest.content_scripts.filter((cs) => cs.js.includes('injected.js'));
  assert(injected.length === 1, `injected.js declared ${injected.length} times`);
});

// ── Summary ────────────────────────────────────────────────────────────────

console.log(`\n=== Results: ${passed} passed, ${failed} failed ===`);
if (failed > 0) {
  console.log('Failures:', failures.join(', '));
  process.exit(1);
}
console.log('ALL TESTS PASSED');
