// Smoke test: load the built WASM glue + binary in Node and verify behavior.
//
// NOTE: with wasm-pack `--target web`, the *module namespace* holds the
// wrapped exports (initRules, matchesUrl, ...). `default()` only performs
// initialization and returns the raw wasm exports object — calling the
// wrapped functions off it silently coerces args to 0. This bit us once.
import { readFileSync } from 'fs';
import { fileURLToPath, pathToFileURL } from 'url';
import { dirname } from 'path';

const here = dirname(fileURLToPath(import.meta.url));
const wasmBytes = readFileSync(`${here}/extension/assets/adblock_engine_bg.wasm`);
console.log('wasm size:', wasmBytes.length);

const mod = await import(pathToFileURL(`${here}/extension/assets/adblock_engine.js`).href);
await mod.default({ module_or_path: wasmBytes });

const api = mod; // wrapped exports live on the module namespace

const rules = [
  '||googleads.g.doubleclick.net^',
  '||googlesyndication.com^',
  '||facebook.net/ads^',
  '*pagead2.googlesyndication.com/pagead*',
  '||doubleclick.net^',
  '||example.com^$domain=x.com',   // skipped: needs page context
  '##.some-class',                 // skipped: cosmetic
  '@@whitelisted.example.com^',    // skipped: whitelist
].join('\n');

const count = api.initRules(rules);
console.log('rules loaded:', count, '(expected 5)');
if (count !== 5) process.exit(1);

const checks = [
  ['https://googleads.g.doubleclick.net/page/ad', 1],
  ['https://ad.googleads.g.doubleclick.net/x', 1],
  ['https://facebook.net/ads/123', 1],
  ['https://facebook.net/other', 0],
  ['https://pagead2.googlesyndication.com/pagead/js', 1],
  ['https://example.com/a', 0],
  ['https://x.example.com/', 0], // $domain rule skipped → no block
];

let ok = true;
for (const [url, expected] of checks) {
  const got = api.matchesUrl(url);
  const pass = got === expected;
  if (!pass) ok = false;
  console.log(pass ? 'PASS' : 'FAIL', url, '=>', got, '(expected', `${expected})`);
}

// HLS strip check
const playlist = [
  '#EXTM3U',
  '#EXT-X-DATERANGE:ID="ad-1",CLASS="STitchedAd"',
  '#EXTINF:5,',
  'seg-ad.ts',
  '#EXT-X-DATERANGE:ID="content-1",CLASS="Content"',
  '#EXTINF:10,',
  'seg-content.ts',
  '#EXT-X-ENDLIST',
].join('\n');
const clean = api.stripHlsAds(playlist);
const hlsOk = typeof clean === 'string' && clean.includes('seg-content.ts') && !clean.includes('seg-ad.ts');
console.log('hls keeps content:', clean.includes('seg-content.ts'), 'drops ad:', !clean.includes('seg-ad.ts'));
if (!hlsOk) ok = false;

// YouTube strip check
const yt = JSON.stringify({
  playerConfig: { adSettings: { enabled: true }, playerAds: [{ id: 'a' }] },
  videoDetails: { title: 'T', adPlacements: [{ id: 'b' }] },
});
const ytClean = api.stripYouTubeAds(yt);
const ytOk = typeof ytClean === 'string' && !ytClean.includes('adSettings') && ytClean.includes('"title"');
console.log('youtube strip ok:', ytOk);
if (!ytOk) ok = false;

console.log(ok ? 'SMOKE TEST PASSED' : 'SMOKE TEST FAILED');
process.exit(ok ? 0 : 1);
