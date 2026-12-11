mod rules;
mod hls;
mod youtube;

use wasm_bindgen::prelude::*;

// ── WASM extern imports ─────────────────────────────────────────────────

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(js_namespace = console)]
    fn log(s: &str);
}

// ── Rule types ──────────────────────────────────────────────────────────

#[derive(Debug, Clone, Copy)]
enum RuleType {
    Domain,
    Subdomain,
    Wildcard,
    RegexFilter,
}

/// A compiled rule ready for matching.
struct CompiledRule {
    rtype: RuleType,
    pattern: &'static str,
    domain_hint: Option<&'static str>,
}

/// The main ad-block engine instance.
pub struct AdBlockEngine {
    rules: Vec<CompiledRule>,
    /// Reusable buffer — avoids per-call allocations.
    _scratch: Vec<u8>,
}

impl AdBlockEngine {
    pub fn new(raw_rules: &str) -> Self {
        let rules = raw_rules
            .lines()
            .filter(|l| {
                let t = l.trim();
                !t.is_empty() && !t.starts_with('!') && !t.starts_with('[')
            })
            .map(|line| Self::compile_rule(line.trim()))
            .filter_map(|r| r)
            .collect();

        Self {
            rules,
            _scratch: vec![0u8; 4096],
        }
    }

    fn compile_rule(line: &str) -> Option<CompiledRule> {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            return None;
        }

        if let Some(rest) = trimmed.strip_prefix('@') {
            let parts: Vec<&str> = rest.splitn(2, ' ').collect();
            if parts.is_empty() {
                return None;
            }
            let directive = parts[0].to_ascii_lowercase();
            let pattern = if parts.len() > 1 {
                Box::leak(parts[1].to_ascii_lowercase().into())
            } else {
                Box::leak(String::new().into())
            };

            match directive.as_str() {
                "domain" => Some(CompiledRule {
                    rtype: RuleType::Domain,
                    pattern,
                    domain_hint: Some(pattern),
                }),
                "sub" => Some(CompiledRule {
                    rtype: RuleType::Subdomain,
                    pattern,
                    domain_hint: Some(pattern),
                }),
                _ => Some(CompiledRule {
                    rtype: RuleType::RegexFilter,
                    pattern,
                    domain_hint: None,
                }),
            }
        } else if trimmed.starts_with('*') {
            let p = Box::leak(trimmed.to_ascii_lowercase().into());
            Some(CompiledRule {
                rtype: RuleType::Wildcard,
                pattern: p,
                domain_hint: None,
            })
        } else {
            let d = Box::leak(trimmed.to_ascii_lowercase().into());
            Some(CompiledRule {
                rtype: RuleType::Domain,
                pattern: d,
                domain_hint: Some(d),
            })
        }
    }

    /// Check a single URL. Returns 0=allowed, 1=blocked, 2=element-blocked.
    fn matches_url(&self, url: &str) -> u8 {
        let url_lower = url.to_ascii_lowercase();

        for rule in &self.rules {
            match rule.rtype {
                RuleType::Domain | RuleType::RegexFilter => {
                    if url_lower.contains(rule.pattern) {
                        return 1;
                    }
                }
                RuleType::Subdomain => {
                    if let Some(hint) = rule.domain_hint {
                        if url_lower.ends_with(hint) || url_lower.contains(hint) {
                            return 1;
                        }
                    }
                }
                RuleType::Wildcard => {
                    if Self::wildcard_match(&url_lower, rule.pattern) {
                        return 1;
                    }
                }
            }
        }
        0
    }

    fn wildcard_match(url: &str, pattern: &str) -> bool {
        if pattern.starts_with('*') && pattern.contains("/*") {
            if let Some(slash_pos) = pattern.find('/') {
                let domain_part = &pattern[1..slash_pos];
                url.contains(domain_part)
            } else {
                false
            }
        } else {
            url.contains(pattern)
        }
    }
}

// ── Global engine (lazily initialized) ──────────────────────────────────

/// The engine is stored in a `OnceCell` so it survives across JS calls
/// without needing to pass a pointer around. WASM is single-threaded,
/// so we use `RefCell` for interior mutability.
use std::cell::RefCell;
use std::rc::Rc;

thread_local! {
    static ENGINE: Rc<RefCell<Option<AdBlockEngine>>> = Rc::new(RefCell::new(None));
}

fn with_engine<R>(f: impl FnOnce(&AdBlockEngine) -> R) -> Option<R> {
    ENGINE.with(|engine| {
        let borrow = engine.borrow();
        borrow.as_ref().map(f)
    })
}

#[allow(dead_code)]
fn with_mut_engine<R>(f: impl FnOnce(&mut AdBlockEngine) -> R) -> Option<R> {
    ENGINE.with(|engine| {
        let mut borrow = engine.borrow_mut();
        borrow.as_mut().map(f)
    })
}

// ── WASM Exports ────────────────────────────────────────────────────────

/// Initialize the ad-block engine from raw rule text.
///
/// Call this ONCE when the content script loads the WASM module.
///
/// # Args
/// - `rules_text`: The full ad-block rule text (e.g. EasyList).
#[wasm_bindgen(js_name = "initRules")]
pub fn init_rules(rules_text: &str) -> u32 {
    let engine = AdBlockEngine::new(rules_text);
    let count = engine.rules.len() as u32;

    // Store in thread-local.
    ENGINE.with(|e| {
        *e.borrow_mut() = Some(engine);
    });

    log(&format!("[adblock-engine] Loaded {} rules", count));
    count
}

/// Check a single URL against loaded rules.
///
/// # Returns
/// - `0` = allowed
/// - `1` = blocked (network rule)
/// - `2` = blocked (element rule)
#[wasm_bindgen(js_name = "matchesUrl")]
pub fn matches_url(url: &str) -> u8 {
    with_engine(|engine| engine.matches_url(url)).unwrap_or(0)
}

/// Batch-check multiple URLs (null-separated).
///
/// # Returns
/// A byte array where each byte is the result for the corresponding URL.
#[wasm_bindgen(js_name = "batchMatch")]
pub fn batch_match(urls_null_separated: &str) -> Vec<u8> {
    with_engine(|engine| {
        let mut out: Vec<u8> = Vec::new();
        for url in urls_null_separated.split('\0') {
            out.push(engine.matches_url(url));
        }
        out
    })
    .unwrap_or_default()
}

/// Get the number of loaded rules.
#[wasm_bindgen(js_name = "ruleCount")]
pub fn rule_count() -> u32 {
    with_engine(|e| e.rules.len() as u32).unwrap_or(0)
}

// ── YouTube ─────────────────────────────────────────────────────────────

/// Strip ad-related fields from a YouTube `ytInitialPlayerResponse` JSON string.
///
/// # Returns
/// The modified JSON string, or the original string if parsing fails.
#[wasm_bindgen(js_name = "stripYouTubeAds")]
pub fn strip_youtube_ads(json_str: &str) -> String {
    youtube::strip_ads(json_str)
}

/// Quick check: does this JSON string contain YouTube ad markers?
///
/// Use this to avoid calling `stripYouTubeAds` when no ads are present.
#[wasm_bindgen(js_name = "hasAdMarkers")]
pub fn has_ad_markers(json_str: &str) -> bool {
    youtube::contains_ad_markers(json_str)
}

// ── HLS playlist (Twitch, Amazon, etc.) ────────────────────────────────

/// Strip ad segments from an HLS playlist (.m3u8) text.
///
/// This is the core of the SSAI bypass for Twitch and Amazon Prime Video.
///
/// # Args
/// - `playlist`: The full .m3u8 playlist text.
///
/// # Returns
/// The cleaned playlist with ad segments removed.
#[wasm_bindgen(js_name = "stripHlsAds")]
pub fn strip_hls_ads(playlist: &str) -> String {
    hls::strip_ad_segments(playlist)
}

/// Check if a URL is an HLS playlist that may contain ads.
#[wasm_bindgen(js_name = "isHlsPlaylist")]
pub fn is_hls_playlist(url: &str) -> bool {
    let url_lower = url.to_ascii_lowercase();
    url_lower.contains(".m3u8")
        || url_lower.contains("manifest")
        || url_lower.contains("playlist")
}

/// Check if a URL points to a YouTube ad endpoint.
#[wasm_bindgen(js_name = "isYouTubeAdUrl")]
pub fn is_youtube_ad_url(url: &str) -> bool {
    let url_lower = url.to_ascii_lowercase();
    url_lower.contains("/ad_status")
        || url_lower.contains("googleads.g.doubleclick")
        || (url_lower.contains("ad") && url_lower.contains("youtube"))
}

// ── Unit tests ──────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_basic_domain_rule() {
        let engine = AdBlockEngine::new("@domain ads.example.com");
        assert_eq!(engine.matches_url("https://ads.example.com/tracker.js"), 1);
        assert_eq!(engine.matches_url("https://example.com/page"), 0);
    }

    #[test]
    fn test_wildcard_rule() {
        let engine = AdBlockEngine::new("*ads.example.com/*");
        assert_eq!(engine.matches_url("https://ads.example.com/banner"), 1);
        assert_eq!(engine.matches_url("https://example.com/page"), 0);
    }

    #[test]
    fn test_hls_strip() {
        let playlist = r#"#EXTM3U
#EXT-X-DATERANGE:ID="ad-123",CLASS="STitchedAd"
#EXTINF:5.0,
ad-segment-1.ts
#EXT-X-DATERANGE:ID="content-1",CLASS="Content"
#EXTINF:10.0,
content-segment-1.ts
#EXT-X-ENDLIST"#;

        let cleaned = hls::strip_ad_segments(playlist);
        assert!(cleaned.contains("content-segment-1.ts"));
        assert!(!cleaned.contains("ad-segment-1.ts"));
    }

    #[test]
    fn test_youtube_strip() {
        let json = r#"{
            "playerConfig": {
                "adSettings": {"enabled": true},
                "playerAds": [{"id": "ad1"}]
            },
            "videoDetails": {
                "title": "Test Video",
                "adPlacements": [{"id": "ad2"}]
            }
        }"#;

        let cleaned = youtube::strip_ads(json);
        assert!(!cleaned.contains("\"adSettings\""));
        assert!(!cleaned.contains("\"playerAds\""));
        assert!(!cleaned.contains("\"adPlacements\""));
        assert!(cleaned.contains("\"title\""));
    }
}
