# Rust Adblock Extension v0.2.0

WASM tabanlı, hafif MV3 reklam engelleyici. Microsoft Edge ve Chrome ile uyumludur.

## Yenilikler (v0.1.0 → v0.2.0)

- **Genel site engelleme**: EasyList tabanlı dinamik declarativeNetRequest kuralları — tüm sitelerde ağ seviyesinde reklam engelleme
- **YouTube video reklamları**: `ytInitialPlayerResponse` senkron tuzak (trap) + `youtubei/v1/player` JSON yanıtlarından reklam alanlarının temizlenmesi
- **Twitch / Amazon HLS reklamları**: `.m3u8` çalma listelerinden reklam segmentlerinin çıkarılması
- **Popup / overlay engelleme**: Türkçe "İzin Ver" / "Daha Sonra" butonlu in-page popup'lar dahil — CSS enjeksiyonu, `Notification` ve `window.open` kancaları
- **MAIN world enjeksiyon**: `injected.js` artık `"world": "MAIN"` ile çalışıyor; izole dünyaya `window.postMessage` köprüsü ile bağlı
- **Tembel WASM yükleme**: Video siteleri dışında WASM yüklenmez (~0 MB ekstra bellek)
- **Rust motoru**: 15/15 birim testi geçen `wasm-engine` — URL eşleştirme, HLS temizleme, YouTube JSON temizleme

## Kurulum

1. Aşağıdaki `rust-adblock-extension.zip` dosyasını indirin
2. ZIP'i bir klasöre çıkarın (`manifest.json` kök seviyede olmalı)
3. Edge/Chrome → `edge://extensions` / `chrome://extensions`
4. "Geliştirici modu"nu açın → "Paketlenmemiş öğe yükle" → çıkarılan klasörü seçin

## Teknik

- Motor: Rust → WebAssembly (~98 KB)
- Kural motoru: Declarative Net Request (ağ seviyesi) + kozmetik CSS (sayfa seviyesi)
- Manifest V3, minimum Chrome/Edge 111
