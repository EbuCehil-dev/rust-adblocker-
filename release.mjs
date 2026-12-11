#!/usr/bin/env node
/**
 * Release packaging script
 * 
 * Creates ZIP with extension/ contents at root level
 * Prepares for GitHub release
 */

import { execSync } from 'child_process';
import { readFileSync, existsSync, rmSync, readdirSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = __dirname;
const EXT_DIR = join(PROJECT_ROOT, 'extension');
const ZIP_NAME = 'rust-adblock-extension.zip';
const ZIP_PATH = join(PROJECT_ROOT, ZIP_NAME);

console.log('=== Creating Release Package ===\n');

// 1. Check extension directory
console.log('[1/4] Checking extension directory...');
if (!existsSync(EXT_DIR)) {
  console.error('[1/4] ✗ extension/ directory not found');
  process.exit(1);
}

const extFiles = readdirSync(EXT_DIR);
console.log('[1/4] Files:', extFiles.join(', '));

// 2. Verify manifest
console.log('\n[2/4] Verifying manifest...');
const manifestPath = join(EXT_DIR, 'manifest.json');
if (!existsSync(manifestPath)) {
  console.error('[2/4] ✗ manifest.json not found');
  process.exit(1);
}

const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
console.log('[2/4] Version:', manifest.version);
console.log('[2/4] Name:', manifest.name);

// 3. Zip the extension
console.log('\n[3/4] Creating ZIP package...');

// Remove old ZIP if exists
if (existsSync(ZIP_PATH)) {
  rmSync(ZIP_PATH);
}

// Use PowerShell Compress-Archive command
// The key is that contents go at ZIP root (not in a subfolder)
const psCommand = `Compress-Archive -Path '${EXT_DIR}\\*' -DestinationPath '${ZIP_PATH}' -Force`;

try {
  execSync(`powershell -Command "${psCommand}"`, { stdio: 'inherit' });
  console.log('[3/4] ✓ ZIP created:', ZIP_PATH);
} catch (e) {
  console.error('[3/4] ✗ Failed to create ZIP:', e.message);
  process.exit(1);
}

// 4. Verify ZIP contents
console.log('\n[4/4] Verifying ZIP contents...');
try {
  const listCmd = `powershell -Command "Expand-Archive -Path '${ZIP_PATH}' -DestinationPath '${__dirname}\\zip_verify' -Force; Get-ChildItem '${__dirname}\\zip_verify' | Select-Object Name, Length"; Expand-Archive -Path '${ZIP_PATH}' -DestinationPath '${__dirname}\\zip_verify' -Force`;
  
  // Clean up verify dir first
  const verifyDir = join(__dirname, 'zip_verify');
  if (existsSync(verifyDir)) {
    rmSync(verifyDir, { recursive: true, force: true });
  }
  
  execSync(`powershell -Command "Expand-Archive -Path '${ZIP_PATH}' -DestinationPath '${verifyDir}' -Force"`, { stdio: 'pipe' });
  const files = readdirSync(verifyDir);
  console.log('[4/4] ZIP contents:', files.join(', '));
  
  // Get ZIP size
  const sizeOutput = execSync(`powershell -Command "(Get-Item '${ZIP_PATH}').Length"`).toString().trim();
  console.log('[4/4] ZIP size:', parseInt(sizeOutput), 'bytes');
  
  // Clean up
  rmSync(verifyDir, { recursive: true, force: true });
} catch (e) {
  console.log('[4/4] ZIP created');
}

console.log('\n=== Release Package Ready ===\n');
console.log('ZIP location:', ZIP_PATH);
console.log('\nNext steps:');
console.log('  1. git add .');
console.log('  2. git commit -m "Release v' + manifest.version + '"');
console.log('  3. git tag v' + manifest.version);
console.log('  4. git push');
console.log('  5. Upload ZIP to GitHub Releases');