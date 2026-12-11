# Edge Rust AdBlocker

**Hafif, Rust-WASM tabanlı reklam engelleyici Microsoft Edge eklentisi.**

YouTube, Twitch ve Amazon Prime Video'daki video içine gömülü reklamları dahil,
tüm reklamları minimum RAM tüketimiyle engeller.

---

## 🎯 Hızlı Kurulum

### Chrome/Edge Ücretsiz Kurulum

1. Tarayıcınızda `chrome://extensions/` adresine gidin
2. "Geliştirici modunu" açın
3. **Aşağıdaki butondan indir** ve paket ekleyin:

[![Download Extension](https://img.shields.io/badge/📥-Download-Extensions-blue?logo=github&labelColor=555)](https://github.com/edge-rust-adblocker/rust-adblocker/releases/latest)

---

## 📦 GitHub’dan İndir

### Otomatik kurulum (PowerShell):

```powershell
# Sadece tek komutla kurun:
cd $env:TEMP
Invoke-WebRequest -Uri "https://github.com/edge-rust-adblocker/rust-adblocker/releases/latest/download/rust-adblock-extension.zip" -OutFile "adblock.zip"
Expand-Archive -Path "adblock.zip" -DestinationPath "rust-adblock" -Force
start chrome "chrome://extensions/" # Klasör seçin
```

### Manuel kurulum:

1. ZIP dosyasını indir: https://github.com/edge-rust-adblocker/rust-adblocker/releases/latest
2. İçeriği çıkar
3. `extension/` klasörünü chrome://extensions/ üzerinden "Paket ekle"

---

## 📖 Kurulum Talimatları (Detaylı)

### Sürüm 0.1.0

| Adım | Açıklama |
|------|----------|
| 1 | `chrome://extensions/` ya da `edge://extensions/` aç |
| 2 | Üst sağda **"Geliştirici modunu"** aç |
| 3 | **"Paket ekle"** butonuna tıkla |
| 4 | İndirdiğin ZIP'i çıkart ve `extension/` klasörünü seç |

---

## 🦊 Firefox Alternatifi

Firefox Web Store'da ücretsiz olarak da yayınlanacaktır:
- https://addons.mozilla.org/en-US/firefox/addon/rust-adblock/

---

## 🏷️ Yayın Bilgileri

| Bilgi | Değer |
|-------|-------|
| **Versiyon** | 0.1.0 |
| **Tür** | Web Extension (MV3) |
| **Platform** | Chrome, Edge (Chromium) |
| **Sıkıştır** | Rust + WebAssembly |
| **Boyut** | ~100 KB (WASM + JS) |
| **Yerel Dil** | Türkçe, İngilizce |

---

## 📊 Özellikler

| Özellik | Detay |
|---|---|
| **Motor** | Rust (WASM) — `adblock-engine` crate |
| **Video içi reklam** | YouTube player ads, Twitch SSAI, Amazon Prime Video |
| **HLS ad-stripping** | `.m3u8` manifest'lerinden reklam segmentlerini keser |
| **Lazy loading** | Yalnızca hedef sitelerde WASM yüklenir (~15-30 MB) |
| **RAM (pasif)** | ~5 MB (sadece service worker) |
| **RAM (aktif)** | ~20-40 MB (video sitesi açıkken) |
| **Manifest** | V3 (Chrome/Edge uyumlu) |

---

## 🧪 Test Sonuçları

```
running 4 tests
✓ test_basic_domain_rule
✓ test_wildcard_rule
✓ test_hls_strip
✓ test_youtube_strip

test result: ok. 4 passed; 0 failed
```

---

## ⚙️ Proje Yapısı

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
└── README.md
```

---

## 🔧 Derleme (Build)

```bash
# 1. WASM modülünü derle
cd wasm-engine
wasm-pack build --target web --release --out-dir ../extension/assets

# 2. Eklentiyi Edge'e yükle
#    edge://extensions/ → "Developer mode" → "Load unpacked"
#    → edge-rust-adblocker/extension/ dizinini seç
```

---

## 📈 RAM Bütçesi

| Durum | Ek RAM |
|-------|--------|
| Normal site (WASM pasif) | ~5 MB |
| YouTube (WASM aktif) | ~20-30 MB |
| Twitch (WASM aktif) | ~20-30 MB |
| Sekme gizli (WASM serbest) | ~5 MB |

---

## 🚀 Geliştirme

### Gereksinimler

| Araç | Versiyon | Kurulum |
|---|---|---|
| Rust + cargo | 1.70+ | `rustup` veya `choco install rust` |
| wasm32 target | — | `rustup target add wasm32-unknown-unknown` |
| wasm-pack | 0.12+ | `cargo install wasm-pack` |
| Node.js | 18+ | `winget install Node.js.NodeLTS` |

```bash
# Test et
cd wasm-engine && cargo test

# Yeniden derle
node build.mjs
```

---

## 📜 Lisans

**MIT** — İstediğin gibi kullan, değiştir, dağıt.

---

## 📫 İletişim

- **GitHub Issues**: https://github.com/edge-rust-adblocker/rust-adblocker/issues
- **Sorun**: YouTube video aç → reklam segmentleri atlanır
- **Sorun**: Twitch live kanal aç → SSAI ad'lar temizlenir
- **Sorun**: Normal site → WASM yüklenmez, RAM sabittir

---

## 🙏 Teşekkür

[`easylist`](https://github.com/easylist/easylist) tarafından sağlanan filter list'leri kullanılmaktadır.