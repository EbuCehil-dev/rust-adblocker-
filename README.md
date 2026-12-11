# Rust Adblock

**Lightweight, Rust-WASM based ad-blocker extension for Chrome/Edge (MV3).**

Blocks all ads on all sites including:
- YouTube video ads (pre-rolls, mid-rolls, overlays)
- Twitch/PrimeVideo HLS stream ads
- Popups, overlays, and notification permission prompts
- Turkish-language permission overlays ("İzin Ver" / "Daha Sonra")

---

## 🎯 Quick Install

### Chrome/Edge Free Installation

1. Go to `chrome://extensions/` (or `edge://extensions/`)
2. Turn on **"Developer mode"**
3. Click **"Load unpacked"** and select the extracted folder

[![Download Extension](https://img.shields.io/badge/📥-Download-Extensions-blue?logo=github&labelColor=555)](https://github.com/EbuCehil-dev/rust-adblocker-/releases/latest)

---

## 📦 Download from GitHub

### Automatic installation (PowerShell):

```powershell
# Download and install in one command:
cd $env:TEMP
Invoke-WebRequest -Uri "https://github.com/EbuCehil-dev/rust-adblocker-/releases/latest/download/rust-adblock-extension.zip" -OutFile "adblock.zip"
Expand-Archive -Path "adblock.zip" -DestinationPath "rust-adblock" -Force
start chrome "chrome://extensions/" # Select the folder
```

### Manual installation:

1. Download the ZIP: https://github.com/EbuCehil-dev/rust-adblocker-/releases/latest
2. Extract the contents
3. Go to `chrome://extensions/` → Enable "Developer mode" → "Load unpacked"
4. Select the **extracted folder** (not a subfolder)

---

## 📖 Installation Instructions

| Step | Action |
|------|--------|
| 1 | Open `chrome://extensions/` or `edge://extensions/` |
| 2 | Enable **"Developer mode"** in the top-right |
| 3 | Click **"Load unpacked"** |
| 4 | Select the extracted extension folder |

---

## 🏷️ Version Info

| Property | Value |
|----------|-------|
| **Version** | 0.2.0 |
| **Type** | Web Extension (MV3) |
| **Platform** | Chrome, Edge (Chromium) |
| **Engine** | Rust → WebAssembly |
| **Size** | ~100 KB (WASM + JS) |
| **Languages** | Turkish, English |

---

## 📊 Features

| Feature | Details |
|---------|---------|
| **Engine** | Rust (WASM) — `adblock-engine` crate |
| **Video ads** | YouTube, Twitch SSAI, Amazon Prime Video |
| **HLS ad-stripping** | Removes reklam segments from `.m3u8` manifests |
| **All-site blocking** | Works on ANY website (Twitter, news, forums, etc.) |
| **Popup/overlay blocker** | Blocks popups and permission overlays |
| **Notification blocker** | Prevents "İzin Ver"/"Daha Sonra" dialogs |
| **Lazy loading** | WASM only loads on video sites (~15-30 MB) |
| **RAM (idle)** | ~5 MB (just service worker) |
| **RAM (video site)** | ~20-40 MB (WASM loaded) |
| **Manifest** | V3 (Chrome/Edge compatible) |

---

## 🧪 Test Results

```
running 15 tests
✓ test_host_anchored_domain
✓ test_plain_domain_rule
✓ test_subdomain_star_host
✓ test_host_with_path
✓ test_wildcard_rule
✓ test_start_anchored_rule
✓ test_caret_boundary
✓ test_resource_type_option_kept
✓ test_domain_option_skipped
✓ test_third_party_option_skipped
✓ test_cosmetic_and_whitelist_skipped
✓ test_open_tail
✓ test_real_easylist_style_rules
✓ test_hls_strip
✓ test_youtube_strip

test result: ok. 15 passed; 0 failed
```

---

## ⚙️ Project Structure

```
edge-rust-adblocker/
├── wasm-engine/              ← Rust WASM module
│   ├── Cargo.toml
│   └── src/
│       ├── lib.rs            ← AdBlockEngine, WASM exports
│       ├── hls.rs            ← Twitch/Amazon HLS playlist parser
│       ├── youtube.rs        ← YouTube player JSON cleaner
│       └── rules.rs          ← Rule parsing
├── extension/
│   ├── manifest.json         ← MV3 manifest (<all_urls> matches)
│   ├── background.js         ← Service worker (DNR rules, updates)
│   ├── content.js            ← URL check, lazy WASM load, IPC
│   ├── injected.js           ← Page script (fetch/XHR hooks, pop-up blocking)
│   ├── options.html          ← Options page
│   ├── options.js
│   └── assets/               ← Build output (WASM + JS glue)
├── wasm-smoke-test.mjs       ← Node.js smoke test
└── README.md
```

---

## 🔧 Build

```bash
# 1. Build the WASM module
cd wasm-engine
"C:\Users\Admin\.cargo\bin\wasm-pack.exe" build --target web --release --out-dir ../extension/assets

# 2. Load extension in Edge
#    edge://extensions/ → "Developer mode" → "Load unpacked"
#    → extension/ folder
```

---

## 📈 Memory Budget

| State | Extra RAM |
|-------|-----------|
| Any site (WASM inactive) | ~5 MB |
| YouTube (WASM active) | ~20-30 MB |
| Twitch (WASM active) | ~20-30 MB |
| Tab hidden (WASM released) | ~5 MB |

---

## 🚀 Development

### Requirements

| Tool | Version | Install |
|------|---------|---------|
| Rust + cargo | 1.70+ | `rustup` or `choco install rust` |
| wasm32 target | — | `rustup target add wasm32-unknown-unknown` |
| wasm-pack | 0.12+ | `cargo install wasm-pack` |
| Node.js | 18+ | `winget install Node.js.NodeLTS` |

```bash
# Run tests
cd wasm-engine && cargo test

# Build extension
node build.mjs
```

---

## 📜 License

**MIT** — Use, modify, and distribute freely.

---

## 📫 Support

- **GitHub Issues**: https://github.com/EbuCehil-dev/rust-adblocker-/issues
- **Issue**: YouTube video → ad segments skipped
- **Issue**: Twitch live → SSAI ads stripped
- **Issue**: Any site → WASM not loaded, RAM unchanged

---

## 🙏 Credits

Uses filter lists from [`easylist`](https://github.com/easylist/easylist) and [`easylistturkish`](https://github.com/easylist/easylistturkish).