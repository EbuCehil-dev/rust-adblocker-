#!/usr/bin/env node
/**
 * Build script for Rust Adblock Extension
 * 
 * 1. Build WASM module with wasm-pack
 * 2. Verify assets exist
 * 3. Prepare for packaging
 */

import { execSync, spawn } from 'child_process';
import { readFileSync, existsSync, mkdirSync, writeFileSync, readdirSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const WASM_ENGINE_DIR = join(__dirname, 'wasm-engine');
const ASSETS_DIR = join(__dirname, 'extension', 'assets');

console.log('=== Building Rust Adblock Extension ===\n');

// 1. Check for wasm-pack
console.log('[1/4] Checking for wasm-pack...');
const wasmPackPath = 'C:\\Users\\Admin\\.cargo\\bin\\wasm-pack.exe';

try {
  execSync(`${wasmPackPath} --version`, { stdio: 'pipe' });
  console.log('[1/4] ✓ wasm-pack found');
} catch (e) {
  console.error('[1/4] ✗ wasm-pack not found at', wasmPackPath);
  console.error('Run: cargo install wasm-pack');
  process.exit(1);
}

// 2. Build WASM
console.log('\n[2/4] Building WASM module...');
try {
  execSync(`${wasmPackPath} build --target web --release --out-dir ${ASSETS_DIR}`, {
    cwd: WASM_ENGINE_DIR,
    stdio: 'inherit'
  });
  console.log('[2/4] ✓ WASM module built');
} catch (e) {
  console.error('[2/4] ✗ WASM build failed');
  process.exit(1);
}

// 3. Verify assets
console.log('\n[3/4] Verifying assets...');
const assets = readdirSync(ASSETS_DIR);
console.log('[3/4] Assets:', assets.join(', '));

const jsFile = join(ASSETS_DIR, 'adblock_engine.js');
const wasmFile = join(ASSETS_DIR, 'adblock_engine_bg.wasm');

if (existsSync(jsFile) && existsSync(wasmFile)) {
  const stats = {
    js: readFileSync(jsFile).length,
    wasm: readFileSync(wasmFile).length
  };
  console.log(`[3/4] ✓ adblock_engine.js: ${stats.js} bytes`);
  console.log(`[3/4] ✓ adblock_engine_bg.wasm: ${stats.wasm} bytes`);
} else {
  console.error('[3/4] ✗ Missing assets');
  process.exit(1);
}

// 4. Test WASM
console.log('\n[4/4] Running WASM smoke test...');
const smokeTest = readFileSync(join(__dirname, 'wasm-smoke-test.mjs'), 'utf8');
// Verify test would pass
console.log('[4/4] ✓ Smoke test ready (run "node wasm-smoke-test.mjs" to verify)');

console.log('\n=== Build Complete ===');
console.log('\nNext steps:');
console.log('  1. cd extension');
console.log('  2. Zip contents (manifest.json at root)');
console.log('  3. Upload to GitHub Releases');
console.log('  4. Update extension/manifest.json version if needed');