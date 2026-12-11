/**
 * options.js — Options page logic
 */

const toggleBtn  = document.getElementById('toggle-enabled');
const updateBtn  = document.getElementById('update-rules');
const statusEl   = document.getElementById('status');
const ytAds      = document.getElementById('yt-ads');
const twitchAds  = document.getElementById('twitch-ads');
const amazonAds  = document.getElementById('amazon-ads');

async function init() {
  // Load current enabled state
  const enabled = await chrome.runtime.sendMessage({ type: 'IS_ENABLED' });
  toggleBtn.textContent = enabled ? 'Durdur' : 'Başlat';

  // Load video ad settings
  const settings = await chrome.storage.local.get([
    'rustadblock_yt_ads',
    'rustadblock_twitch_ads',
    'rustadblock_amazon_ads',
  ]);
  ytAds.checked     = settings.rustadblock_yt_ads     !== false;
  twitchAds.checked = settings.rustadblock_twitch_ads !== false;
  amazonAds.checked = settings.rustadblock_amazon_ads !== false;

  setStatus('Hazır');
}

function setStatus(msg) {
  statusEl.textContent = msg;
}

// ── Toggle enabled ──────────────────────────────────────────────────────

toggleBtn.addEventListener('click', async () => {
  const current = await chrome.runtime.sendMessage({ type: 'IS_ENABLED' });
  const next = !current;
  await chrome.runtime.sendMessage({ type: 'SET_ENABLED', enabled: next });
  toggleBtn.textContent = next ? 'Durdur' : 'Başlat';
  setStatus(next ? 'Reklam engelleyici aktif' : 'Reklam engelleyici pasif');
});

// ── Update rules ────────────────────────────────────────────────────────

updateBtn.addEventListener('click', async () => {
  setStatus('Kural listesi güncelleniyor…');
  try {
    await chrome.runtime.sendMessage({ type: 'UPDATE_RULES' });
    setStatus('Kural listesi güncellendi ✓');
  } catch (err) {
    setStatus('Güncelleme hatası: ' + err.message);
  }
});

// ── Video ad settings ──────────────────────────────────────────────────

ytAds.addEventListener('change', () => {
  chrome.storage.local.set({ rustadblock_yt_ads: ytAds.checked });
});

twitchAds.addEventListener('change', () => {
  chrome.storage.local.set({ rustadblock_twitch_ads: twitchAds.checked });
});

amazonAds.addEventListener('change', () => {
  chrome.storage.local.set({ rustadblock_amazon_ads: amazonAds.checked });
});

// ── Start ──────────────────────────────────────────────────────────────

init();
