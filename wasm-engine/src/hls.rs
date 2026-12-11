//! HLS playlist ad-segment stripping for SSAI bypass (Twitch, Amazon, etc.)
//!
//! Server-Side Ad Insertion (SSAI) works by stitching ad segments into
//! the same HLS playlist as the live content. This module removes those
//! ad segments from the playlist before the video player sees them.
//!
//! Detection heuristics (used in order):
//! 1. `#EXT-X-DATERANGE` with `ID="ad-*"` or `CLASS="STitchedAd"`
//! 2. Segment URLs containing `/ads/`, `/ad-`, `/stitch/`
//! 3. `#EXT-X-DISCONTINUITY` boundaries that separate ad from content
//!
//! The function operates on the raw playlist text line-by-line to
//! minimize memory allocation.

/// Strip ad segments from an HLS playlist text.
///
/// Returns a new String with ad lines removed.
pub fn strip_ad_segments(playlist: &str) -> String {
    // Pre-allocate output buffer to avoid repeated reallocations.
    // A typical Twitch live playlist is ~2-5 KB.
    let mut out: String = String::with_capacity(playlist.len());

    // Track whether we're inside an ad section.
    // We use a simple state machine:
    //   - When we hit a DATERANGE with an ad ID, skip the following
    //     segment lines until the next DATERANGE or non-ad segment.
    let mut in_ad_section = false;

    for line in playlist.lines() {
        let trimmed = line.trim();

        // Skip empty lines.
        if trimmed.is_empty() {
            continue;
        }

        // ── Detection 1: #EXT-X-DATERANGE with ad identifier ──
        if trimmed.starts_with("#EXT-X-DATERANGE") {
            if is_ad_daterange(trimmed) {
                in_ad_section = true;
                continue; // Drop this DATERANGE line
            } else {
                in_ad_section = false;
                out.push_str(trimmed);
                out.push('\n');
                continue;
            }
        }

        // ── Detection 2: Segment URL contains ad markers ──
        if !trimmed.starts_with('#') {
            // This is a segment URL line.
            // Drop it if:
            //   a) The URL itself looks like an ad segment, OR
            //   b) We are inside a DATERANGE-marked ad section.
            if is_ad_segment_url(trimmed) || in_ad_section {
                continue;
            }
            // Reset ad-section state when we hit a normal segment
            // (the ad section ended at the previous DATERANGE).
            in_ad_section = false;
        }

        // ── Detection 3: #EXT-X-DISCONTINUITY separates ad from content ──
        if trimmed == "#EXT-X-DISCONTINUITY" {
            // Keep it (it's structural), but reset ad state.
            in_ad_section = false;
            out.push_str(trimmed);
            out.push('\n');
            continue;
        }

        // All other lines (headers, normal segments) are kept.
        out.push_str(trimmed);
        out.push('\n');
    }

    // Ensure the playlist ends with #EXT-X-ENDLIST if it did originally.
    // (We already preserved it above.)

    out
}

/// Check if a `#EXT-X-DATERANGE` tag marks an ad insertion.
///
/// Twitch uses: `#EXT-X-DATERANGE:ID="ad-xyz",CLASS="STitchedAd"`
/// Other providers use similar patterns.
fn is_ad_daterange(line: &str) -> bool {
    let lower = line.to_ascii_lowercase();

    // Look for ad-related DATERANGE attributes.
    // Twitch: ID="ad-...", CLASS="STitchedAd"
    // Amazon: ID="ads_...", CLASS="Ads"
    lower.contains("id=\"ad-")
        || lower.contains("id=\"ads_")
        || lower.contains("class=\"stitchedad\"")
        || lower.contains("class=\"ads\"")
        || lower.contains("descriptor=\"ad")
}

/// Check if a segment URL looks like an ad segment.
///
/// Common patterns:
/// - URLs containing `/ads/` or `/ad/`
/// - Segment files with `-ad` in the name
/// - URLs with `adStitched` query params
fn is_ad_segment_url(url: &str) -> bool {
    let lower = url.to_ascii_lowercase();

    lower.contains("/ads/")
        || lower.contains("/ad/")
        || lower.contains("-ad")
        || lower.contains("adstitched")
        || lower.contains("ad_stitched")
        || lower.contains("adsegment")
}
