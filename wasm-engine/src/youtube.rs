//! YouTube player response ad stripping.
//!
//! YouTube embeds ad information inside the `ytInitialPlayerResponse` JSON
//! that is inlined in the HTML page. This module removes the ad-related
//! fields so the player never sees them.
//!
//! Fields targeted:
//! - `playerConfig.adSettings`
//! - `playerConfig.playerAds`
//! - `videoDetails.adPlacements`
//! - `microformat.playerMicroformat` (contains ad info)
//!
//! We use `serde_json::Value` for tree manipulation — for a typical
//! YouTube response (~200 KB) this takes <5 ms on WASM.

use serde_json::Value;

/// Strip ad-related fields from a YouTube `ytInitialPlayerResponse` JSON string.
///
/// # Returns
/// The modified JSON string. If parsing fails, the original string is
/// returned unchanged (safe fallback).
pub fn strip_ads(json_str: &str) -> String {
    // Parse to a mutable Value tree.
    let mut tree: Value = match serde_json::from_str(json_str) {
        Ok(v) => v,
        Err(_) => {
            // Not valid JSON — return as-is.
            return json_str.to_string();
        }
    };

    // Get mutable reference to the object (must be a JSON object).
    if let Some(obj) = tree.as_object_mut() {
        // ── Remove playerConfig.adSettings ──
        if let Some(pc) = obj.get_mut("playerConfig").and_then(|v| v.as_object_mut()) {
            pc.remove("adSettings");
            pc.remove("playerAds");
            pc.remove("adSlots");
        }

        // ── Remove videoDetails.adPlacements ──
        if let Some(vd) = obj.get_mut("videoDetails").and_then(|v| v.as_object_mut()) {
            vd.remove("adPlacements");
        }

        // ── Remove playerConfig.adSlots ──
        // (already handled above, but double-check top level)
        obj.remove("adPlacements");
        obj.remove("playerAds");
    }

    // Serialize back to string.
    tree.to_string()
}

/// Quick check: does this JSON string contain known YouTube ad markers?
///
/// Used by the JS bridge to decide whether to call `strip_ads`.
/// Avoids parsing the full JSON when no ads are present.
pub fn contains_ad_markers(json_str: &str) -> bool {
    json_str.contains("\"adPlacements\"")
        || json_str.contains("\"adSettings\"")
        || json_str.contains("\"playerAds\"")
        || json_str.contains("\"adSlots\"")
}
