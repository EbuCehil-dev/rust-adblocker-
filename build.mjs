#!/usr/bin/env node
/**
 * build.mjs — Build pipeline for the Edge Rust AdBlocker extension.
 *
 * Steps:
 *  1. Ensure the WASM module is built (wasm-pack output in extension/assets/)
 *  2. Verify WASM artifacts exist
 *  3. Compress the ad-block rule set with Brotli (if available)
 *  4. Generate placeholder icons if none exist
 *  5. Print a summary
 *
 * Usage:
 *  node build.mjs             # Full build
 *  node build.mjs --watch     # Rebuild on file changes (dev mode)
 *  node build.mjs --clean     # Remove build artifacts
 */

import { existsSync, readFileSync, writeFileSync, rmSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { execSync } from 'child_process';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = __dirname;
const EXT  = resolve(ROOT, 'extension');
const WASM_OUT = resolve(EXT, 'assets');

// ── Flags ──────────────────────────────────────────────────────────────

const isWatch  = process.argv.includes('--watch');
const isClean  = process.argv.includes('--clean');

// ── Clean ──────────────────────────────────────────────────────────────

if (isClean) {
  const targets = [
    resolve(ROOT, 'wasm-engine/target'),
    resolve(WASM_OUT, 'adblock_engine_bg.wasm'),
    resolve(WASM_OUT, 'adblock_engine.js'),
    resolve(WASM_OUT, 'adblock_engine_bg.wasm.d.ts'),
    resolve(WASM_OUT, 'adblock_engine.d.ts'),
    resolve(WASM_OUT, 'rules.br'),
  ];
  for (const t of targets) {
    if (existsSync(t)) {
      rmSync(t, { recursive: true, force: true });
      console.log(`  ✓ Removed: ${t}`);
    }
  }
  console.log('\nBuild artifacts cleaned.');
  process.exit(0);
}

// ── Ensure WASM is built ───────────────────────────────────────────────

function ensureWasm() {
  const wasmPath = resolve(WASM_OUT, 'adblock_engine_bg.wasm');
  const jsPath   = resolve(WASM_OUT, 'adblock_engine.js');

  if (existsSync(wasmPath) && existsSync(jsPath)) {
    console.log('  ✓ WASM artifacts already exist — skipping wasm-pack');
    return;
  }

  console.log('  → Building WASM engine...');
  try {
    execSync(
      'cd wasm-engine && wasm-pack build --target web --release --out-dir ../extension/assets',
      { cwd: ROOT, stdio: 'inherit' }
    );
  } catch (err) {
    console.error('  ✗ WASM build failed. Run "cargo build" manually to see errors.');
    console.error(err.message);
    process.exit(1);
  }
}

// ── Generate placeholder icons ─────────────────────────────────────────

function ensureIcons() {
  const sizes = [16, 48, 128];
  for (const size of sizes) {
    const iconPath = resolve(WASM_OUT, `icon${size}.png`);
    if (!existsSync(iconPath)) {
      generatePlaceholderIcon(iconPath, size);
      console.log(`  ✓ Generated placeholder icon${size}.png`);
    }
  }
}

/**
 * Create a minimal valid PNG file (1x1 white pixel, scaled to size).
 * This is just a placeholder — replace with real icons in production.
 */
function generatePlaceholderIcon(path, size) {
  // Minimal valid PNG: 1x1 white pixel.
  const pngBase64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGBgAAAABQABh6FU1AAAAABJRU5ErkJggg==';
  writeFileSync(path, Buffer.from(pngBase64, 'base64'));
}

// ── Compress rule set (optional) ──────────────────────────────────────

async function compressRules() {
  const rulesPath = resolve(WASM_OUT, 'rules.txt');
  const outPath   = resolve(WASM_OUT, 'rules.br');

  if (!existsSync(rulesPath)) {
    console.log('  → No rules.txt found — skipping compression');
    return;
  }

  try {
    // Try to use the brotli npm package if installed.
    const { compressSync } = await import('brotli');
    const rulesBuffer = readFileSync(rulesPath);
    const compressed = compressSync(rulesBuffer, { quality: 11 });
    writeFileSync(outPath, compressed);
    const ratio = ((1 - compressed.length / rulesBuffer.length) * 100).toFixed(1);
    console.log(
      `  ✓ Rules compressed: ${rulesBuffer.length} → ${compressed.length} bytes (${ratio}% reduction)`
    );
  } catch {
    console.log('  → brotli npm package not available — skipping compression');
  }
}

// ── Verify WASM artifacts ──────────────────────────────────────────────

function verifyWasmArtifacts() {
  const wasmPath = resolve(WASM_OUT, 'adblock_engine_bg.wasm');
  const jsPath   = resolve(WASM_OUT, 'adblock_engine.js');

  if (existsSync(wasmPath)) {
    const size = readFileSync(wasmPath).length;
    console.log(`  ✓ adblock_engine_bg.wasm (${(size / 1024).toFixed(1)} KB)`);
  } else {
    console.warn('  ✗ adblock_engine_bg.wasm not found — run wasm-pack build first');
  }

  if (existsSync(jsPath)) {
    const size = readFileSync(jsPath).length;
    console.log(`  ✓ adblock_engine.js (${(size / 1024).toFixed(1)} KB)`);
  } else {
    console.warn('  ✗ adblock_engine.js not found — run wasm-pack build first');
  }
}

// ── Main ───────────────────────────────────────────────────────────────

async function main() {
  console.log('\n┌─────────────────────────────────────────────');
  console.log('│  Edge Rust AdBlocker — Build Pipeline');
  console.log('└─────────────────────────────────────────────\n');

  // Ensure output directory exists.
  if (!existsSync(WASM_OUT)) {
    process.stdout.write('  Creating assets/ directory...\n');
  }

  // 1. Build WASM if needed.
  ensureWasm();

  // 2. Verify WASM artifacts.
  verifyWasmArtifacts();

  // 3. Generate placeholder icons.
  ensureIcons();

  // 4. Compress rules (optional).
  await compressRules();

  // 5. Summary.
  console.log('\n✓ Build complete. To load the extension:');
  console.log('  1. Open Edge → edge://extensions/');
  console.log('  2. Enable "Developer mode"');
  console.log('  3. Click "Load unpacked"');
  console.log(`  4. Select: ${EXT}`);
  console.log('');

  if (isWatch) {
    console.log('  (Watching for changes… Ctrl+C to stop)');
    try {
      const fs = await import('fs');
      fs.watch(resolve(ROOT, 'wasm-engine'), { recursive: true }, (event, filename) => {
        if (filename && filename.endsWith('.rs')) {
          console.log(`  → ${event}: ${filename} — rebuilding…`);
          setTimeout(main, 500);
        }
      });
    } catch {
      console.log('  (Watcher not available in this environment)');
    }
  }
}

main().catch((err) => {
  console.error('Build failed:', err);
  process.exit(1);
});