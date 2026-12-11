# Edge Rust AdBlocker

**Hafif, Rust-WASM tabanlı reklam engelleyici Microsoft Edge eklentisi.**

YouTube, Twitch ve Amazon Prime Video'daki video içine gömülü reklamları dahil,
tüm reklamları minimum RAM tüketimiyle engeller.

## Özellikler

| Özellik | Detay |
|---|---|
| **Motor** | Rust (WASM) — `adblock-engine` crate |
| **Video içi reklam** | YouTube player ads, Twitch SSAI, Amazon Prime Video |
| **HLS ad-stripping** | `.m3u8` manifest'lerinden reklam segmentlerini keser |
| **Lazy loading** | Yalnızca hedef sitelerde WASM yüklenir (~15-30 MB) |
| **RAM (pasif)** | ~5 MB (sadece service worker) |
| **RAM (aktif)** | ~20-40 MB (video sitesi açıkken) |
| **Manifest** | V3 (Chrome/Edge uyumlu) |

## Proje Yapısı

```
edge-rust-adblocker/
├── wasm-engine/              ← Rust WASM modülü
│   ├── Cargo.toml
│   └── src/
│       ├── lib.rs            ← AdBlockEngine, WASM export'ları
│       ├── hls.rs            ← Twitch/Amazon HLS playlist parser
│       ├── youtube.rs        ← YouTube player JSON temizleyici
│       └── rules.rs          ← Kural parse / yönetim
├── extension/
│   ├── manifest.json         ← MV3 manifest
│   ├── background.js         ← Service worker (DNR kuralları, kural güncelleme)
│   ├── content.js            ← URL kontrolü, lazy WASM load, IPC köprüsü
│   ├── injected.js           ← Sayfa içine inject edilen script (fetch/XHR hook)
│   ├── options.html          ← Ayarlar sayfası
│   ├── options.js
│   └── assets/               ← Build çıktısı (WASM binary + JS glue)
├── build.mjs                 ← Build pipeline
├── package.json
└── .gitignore
```

## Gereksinimler

| Araç | Versiyon | Kurulum |
|---|---|---|
| Rust + cargo | 1.70+ | `rustup` veya `choco install rust` |
| wasm32 target | — | `rustup target add wasm32-unknown-unknown` |
| wasm-pack | 0.12+ | `cargo install wasm-pack` |
| Node.js | 18+ | `winget install Node.js.NodeLTS` |

## Derleme

```bash
# 1. WASM modülünü derle
cd wasm-engine
wasm-pack build --target web --release --out-dir ../extension/assets

# 2. (Opsiyonel) Kural setini sıkıştır
#    rules.txt dosyasını extension/assets/ dizinine koy, sonra:
npx brotli compress rules.txt -o rules.br

# 3. Eklentiyi Edge'e yükle
#    edge://extensions/ → "Developer mode" → "Load unpacked"
#    → edge-rust-adblocker/extension/ dizinini seç
```

## Test Etme

```bash
# Rust unit testleri
cd wasm-engine && cargo test

# Manuel test
# 1. YouTube video aç → reklam segmentleri atlanır
# 2. Twitch live kanal aç → SSAI ad'lar temizlenir
# 3. Normal site → WASM yüklenmez, RAM sabittir
```

## RAM Bütçesi

| Durum | Ek RAM |
|---|---|
| Normal site (WASM pasif) | ~5 MB |
| YouTube (WASM aktif) | ~20-30 MB |
| Twitch (WASM aktif) | ~20-30 MB |
| Sekme gizli (WASM serbest) | ~5 MB |

## Lisans

MIT — istediğin gibi kullan, değiştir, dağıt.
