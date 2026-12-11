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

// ── Rule model ──────────────────────────────────────────────────────────
//
// Filters are matched with a uBlock-style matcher covering the syntax
// that actually appears in rule lists (EasyList & co):
//   * `||`  → protocol-agnostic host anchor (matches host + subdomains)
//   * `|`   → start-of-URL anchor
//   * `*`   → wildcard (any string)
//   * `^`   → component boundary (at / ? & = . : or end of string)
//   * `$`   → options (resource types, domain restrictions, ...)
//
// Filters that need page context we cannot evaluate from a bare URL are
// skipped: `@@` whitelists, `##` cosmetics, `@` directives, and options
// `$domain`, `$~domain`, `$third-party`, `$generates`. The background
// DNR pipeline applies the same lists at the network layer, so nothing
// is lost — the WASM engine is a second, in-page layer.

#[derive(Debug, Clone, PartialEq)]
enum Tok {
    /// Literal text fragment.
    Lit(String),
    /// `^` — component boundary.
    Caret,
}

#[derive(Debug, Clone)]
struct CompiledRule {
    /// True for `||` filters.
    host_anchored: bool,
    /// True for `|` / `||` filters (pattern must start at URL beginning).
    start_anchored: bool,
    /// `||` filter: domain core (host part with a leading `*` / `*.`
    /// stripped, lower-cased). Used for the fast subdomain check.
    host_core: String,
    /// `||` filter: host part is too exotic for the fast path and needs
    /// generic token matching.
    host_tokens: Vec<Tok>,
    /// `||` filter: path part tokens (pattern from the first `/` on).
    path_tokens: Vec<Tok>,
    /// Pattern ends with `*` (open tail — no end assertion).
    ends_open: bool,
    /// Non-`||` filter: whole-pattern tokens (host + path pieces).
    whole_tokens: Vec<Tok>,
}

/// The main ad-block engine instance.
pub struct AdBlockEngine {
    rules: Vec<CompiledRule>,
}

impl AdBlockEngine {
    pub fn new(raw_rules: &str) -> Self {
        let rules = raw_rules
            .lines()
            .filter_map(|line| Self::compile_rule(line.trim()))
            .collect();

        Self { rules }
    }

    // ── Compilation ─────────────────────────────────────────────────────

    fn compile_rule(line: &str) -> Option<CompiledRule> {
        let t = line.trim();
        if t.is_empty() || t.starts_with('!') || t.starts_with('[') {
            return None;
        }
        if t.starts_with('#') {
            // Cosmetic / element rules — handled by CSS injection, not URLs.
            return None;
        }
        if t.starts_with('@') {
            // Whitelist (@@) or directives (@domain etc.) — not supported.
            return None;
        }

        // Split off `$options`.
        let (filter, options) = match t.find('$') {
            Some(i) => (t[..i].trim(), t[i + 1..].trim()),
            None => (t, ""),
        };
        if filter.is_empty() {
            return None;
        }

        // Option gating: skip rules that need page context we don't have.
        for opt in options.split(',') {
            let o = opt.trim().to_ascii_lowercase();
            if o.is_empty() {
                continue;
            }
            let skip = o == "generates"
                || o == "badfilter"
                || o == "third-party"
                || o == "first-party"
                || o == "3p"
                || o == "1p"
                || o.starts_with("domain")
                || o.starts_with('~');
            if skip {
                return None;
            }
        }

        let filter = filter.to_ascii_lowercase();

        // A lone "*" matches everything — useless and dangerous.
        if filter == "*" || filter == "||*" {
            return None;
        }

        // Tokenize a piece of the pattern: `*` separates, `^` becomes a Caret.
        fn tokenize(piece: &str) -> Vec<Tok> {
            let mut toks = Vec::new();
            let mut buf = String::new();
            for ch in piece.chars() {
                match ch {
                    '*' => {
                        if !buf.is_empty() {
                            toks.push(Tok::Lit(std::mem::take(&mut buf)));
                        }
                    }
                    '^' => {
                        if !buf.is_empty() {
                            toks.push(Tok::Lit(std::mem::take(&mut buf)));
                        }
                        toks.push(Tok::Caret);
                    }
                    _ => buf.push(ch),
                }
            }
            if !buf.is_empty() {
                toks.push(Tok::Lit(buf));
            }
            toks
        }

        let ends_open = filter.ends_with('*');

        if let Some(rest) = filter.strip_prefix("||") {
            // ── Host-anchored filter ────────────────────────────────────
            let (host_piece, path_piece) = match rest.find('/') {
                Some(i) => (&rest[..i], &rest[i..]),
                None => (rest, ""),
            };

            // Domain core: strip one leading wildcard segment ("*" or ".*")
            // and trailing caret/star so the fast subdomain check works.
            let unstarred = host_piece
                .strip_prefix("*.")
                .or_else(|| host_piece.strip_prefix('*'))
                .unwrap_or(host_piece);
            let core = unstarred.trim_end_matches('^').trim_end_matches('*');

            // Exotic host (a '*' inside the domain, e.g. "a*.b.com") needs
            // generic token matching instead of the fast path.
            let host_has_exotic_star = unstarred.contains('*');

            Some(CompiledRule {
                host_anchored: true,
                start_anchored: true,
                host_core: core.to_string(),
                host_tokens: if host_has_exotic_star {
                    tokenize(host_piece)
                } else {
                    Vec::new()
                },
                path_tokens: if path_piece.is_empty() {
                    Vec::new()
                } else {
                    tokenize(path_piece)
                },
                ends_open,
                whole_tokens: Vec::new(),
            })
        } else if filter.starts_with('|') {
            // ── Start-anchored (scheme) filter ──────────────────────────
            Some(CompiledRule {
                host_anchored: false,
                start_anchored: true,
                host_core: String::new(),
                host_tokens: Vec::new(),
                path_tokens: Vec::new(),
                ends_open,
                whole_tokens: tokenize(&filter[1..]),
            })
        } else {
            // ── Unanchored filter: substring search anywhere in URL ────
            Some(CompiledRule {
                host_anchored: false,
                start_anchored: false,
                host_core: String::new(),
                host_tokens: Vec::new(),
                path_tokens: Vec::new(),
                ends_open,
                whole_tokens: tokenize(&filter),
            })
        }
    }

    // ── Matching ────────────────────────────────────────────────────────

    /// Number of compiled rules (for tests / diagnostics).
    pub fn rule_count(&self) -> usize {
        self.rules.len()
    }

    const BOUNDARY_SEPS: [char; 6] = ['/', '?', '&', '=', '.', ':'];

    fn is_boundary(s: &str, pos: usize) -> bool {
        if pos >= s.len() {
            return true;
        }
        s[pos..]
            .chars()
            .next()
            .map(|c| Self::BOUNDARY_SEPS.contains(&c))
            .unwrap_or(true)
    }

    /// Match `tokens` against `s`, searching from `start`.
    /// With `start_anchor` the first literal must sit exactly at `start`.
    /// Returns the position after the last matched token, or None.
    fn match_tokens(s: &str, tokens: &[Tok], start: usize, start_anchor: bool) -> Option<usize> {
        let mut pos = start;
        let mut first = true;
        for tok in tokens {
            match tok {
                Tok::Caret => {
                    if !Self::is_boundary(s, pos) {
                        return None;
                    }
                }
                Tok::Lit(t) => {
                    if t.is_empty() {
                        continue;
                    }
                    let rest = &s[pos..];
                    if first && start_anchor {
                        if !rest.starts_with(t.as_str()) {
                            return None;
                        }
                        pos += t.len();
                    } else {
                        let i = rest.find(t.as_str())?;
                        pos += i + t.len();
                    }
                }
            }
            first = false;
        }
        Some(pos)
    }

    /// Check the path part of a URL against a host-anchored rule.
    fn check_path(rule: &CompiledRule, path_str: &str) -> bool {
        if rule.path_tokens.is_empty() {
            return true;
        }
        let end = match Self::match_tokens(path_str, &rule.path_tokens, 0, true) {
            Some(p) => p,
            None => return false,
        };
        if rule.ends_open {
            return true;
        }
        if rule.path_tokens.last() == Some(&Tok::Caret) {
            return true;
        }
        end == path_str.len()
    }

    /// Check a single URL. Returns 0 = allowed, 1 = blocked.
    pub fn matches_url(&self, url: &str) -> u8 {
        for rule in &self.rules {
            if Self::rule_matches(rule, url) {
                return 1;
            }
        }
        0
    }

    fn rule_matches(rule: &CompiledRule, url: &str) -> bool {
        let u = url.to_ascii_lowercase();

        // ── Host-anchored: resolve host, then match host + path. ──────
        if rule.host_anchored {
            let after = match u.strip_prefix("https://").or_else(|| u.strip_prefix("http://")) {
                Some(rest) => rest,
                None => return false,
            };
            let host_end = after
                .find(|c: char| matches!(c, '/' | '?' | '#' | ':'))
                .unwrap_or(after.len());
            let host = &after[..host_end];
            let path_str = &after[host_end..];

            // Host match.
            let host_ok = if rule.host_tokens.is_empty() {
                // Fast subdomain check: host == core or *.core.
                let core = rule.host_core.as_str();
                if core.is_empty() {
                    true
                } else {
                    host == core || host.ends_with(&format!(".{core}"))
                }
            } else {
                match Self::match_tokens(host, &rule.host_tokens, 0, true) {
                    Some(p) => {
                        if rule.ends_open || rule.path_tokens.is_empty() {
                            rule.host_tokens.last() == Some(&Tok::Caret)
                                || p == host.len()
                                || Self::is_boundary(host, p)
                        } else {
                            p == host.len()
                        }
                    }
                    None => false,
                }
            };
            if !host_ok {
                return false;
            }
            Self::check_path(rule, path_str)
        }

        // ── Non-host-anchored: match over the whole URL. ──────────────
        else {
            if rule.whole_tokens.is_empty() {
                return false;
            }
            let end = if rule.start_anchored {
                match Self::match_tokens(&u, &rule.whole_tokens, 0, true) {
                    Some(p) => p,
                    None => return false,
                }
            } else {
                // Unanchored: the pattern may match anywhere in the URL.
                match Self::match_tokens(&u, &rule.whole_tokens, 0, false) {
                    Some(_) => return true,
                    None => return false,
                }
            };

            // Trailing assertion (only meaningful for start-anchored).
            if rule.ends_open {
                return true;
            }
            if rule.whole_tokens.last() == Some(&Tok::Caret) {
                return true;
            }
            end == u.len()
        }
    }
}

// ── Global engine (lazily initialized) ──────────────────────────────────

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
/// - `1` = blocked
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
        let mut out: Vec<u8> = Vec::with_capacity(urls_null_separated.len() / 32);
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

    fn match_one(rule: &str, url: &str) -> u8 {
        AdBlockEngine::new(rule).matches_url(url)
    }

    #[test]
    fn test_host_anchored_domain() {
        assert_eq!(
            match_one("||googleads.g.doubleclick.net^", "https://googleads.g.doubleclick.net/page/ad?x=1"),
            1
        );
        assert_eq!(
            match_one("||googleads.g.doubleclick.net^", "https://ad.googleads.g.doubleclick.net/p"),
            1
        ); // subdomain
        assert_eq!(
            match_one("||googleads.g.doubleclick.net^", "https://googleads.g.doubleclick.net.evil.com/x"),
            0
        );
        assert_eq!(
            match_one("||googleads.g.doubleclick.net^", "https://example.com/googleads.g.doubleclick.net/x"),
            0
        );
    }

    #[test]
    fn test_plain_domain_rule() {
        assert_eq!(match_one("||example.com^", "http://example.com/"), 1);
        assert_eq!(match_one("||example.com^", "https://sub.example.com/deep/path"), 1);
        assert_eq!(match_one("||example.com^", "https://notexample.com/"), 0);
    }

    #[test]
    fn test_subdomain_star_host() {
        assert_eq!(match_one("||*.example.com^", "https://a.example.com/x"), 1);
        assert_eq!(match_one("||*.example.com^", "https://example.com/x"), 1);
        assert_eq!(match_one("||*.example.com.com", "https://example.com/x"), 0);
        assert_eq!(match_one("||*.example.com", "https://evil.example.com/x"), 1);
    }

    #[test]
    fn test_host_with_path() {
        assert_eq!(match_one("||example.com/ads^", "https://example.com/ads?x=1"), 1);
        assert_eq!(match_one("||example.com/ads^", "https://example.com/adsx"), 0);
        assert_eq!(match_one("||example.com/ads^", "https://example.com/ads"), 1);
        assert_eq!(match_one("||example.com/ads/*", "https://example.com/ads/a/b"), 1);
        assert_eq!(match_one("||example.com/ads/*", "https://example.com/other"), 0);
        assert_eq!(match_one("||example.com/ads", "https://example.com/ads2"), 0);
        assert_eq!(match_one("||example.com/ads", "https://example.com/ads"), 1);
    }

    #[test]
    fn test_wildcard_rule() {
        assert_eq!(match_one("*ads.example.com/*", "https://ads.example.com/banner"), 1);
        assert_eq!(match_one("*ads.example.com/*", "https://example.com/page"), 0);
        assert_eq!(match_one("*ads.example.com/*", "https://x.com/ads.example.com/y"), 1);
    }

    #[test]
    fn test_start_anchored_rule() {
        assert_eq!(match_one("|https://example.com/ads*", "https://example.com/ads/123"), 1);
        assert_eq!(match_one("|https://example.com/ads*", "http://example.com/ads/123"), 0);
        assert_eq!(match_one("|https://example.com/ads*", "https://example.com/notads"), 0);
        assert_eq!(match_one("|https://example.com/ads*", "https://x.com|https://example.com/ads"), 0);
    }

    #[test]
    fn test_caret_boundary() {
        assert_eq!(match_one("example.com/page^", "https://example.com/page?x=1"), 1);
        assert_eq!(match_one("example.com/page^", "https://example.com/page"), 1);
        assert_eq!(match_one("example.com/page^", "https://example.com/pages"), 0);
    }

    #[test]
    fn test_resource_type_option_kept() {
        assert_eq!(
            match_one("||ads.example.com^$script,xmlhttprequest", "https://ads.example.com/lib.js"),
            1
        );
    }

    #[test]
    fn test_domain_option_skipped() {
        // $domain / $~domain rules need page context → skipped in WASM.
        let engine = AdBlockEngine::new("||ads.example.com^$domain=example.com,bad.com");
        assert_eq!(engine.rule_count(), 0);
    }

    #[test]
    fn test_third_party_option_skipped() {
        let engine = AdBlockEngine::new("||tracker.example.com^$third-party");
        assert_eq!(engine.rule_count(), 0);
    }

    #[test]
    fn test_cosmetic_and_whitelist_skipped() {
        let engine = AdBlockEngine::new("##.ad-banner\n@@whitelist.example.com^");
        assert_eq!(engine.rule_count(), 0);
    }

    #[test]
    fn test_open_tail() {
        assert_eq!(match_one("||example.com/*", "https://example.com/anything/at/all"), 1);
        assert_eq!(match_one("||example.com/*", "https://example.com"), 0); // no path
        assert_eq!(match_one("||example.com*", "https://example.com"), 1);
    }

    #[test]
    fn test_real_easylist_style_rules() {
        let rules = "||googlesyndication.com^
||adservice.google.com^
||facebook.net/ads^
*pagead2.googlesyndication.com/pagead*
||doubleclick.net^$third-party
##.ad-container
@@trusted.example.com^";
        let engine = AdBlockEngine::new(rules);
        // 4 compiled rules (third-party + cosmetic + whitelist skipped).
        assert_eq!(engine.rule_count(), 4);
        assert_eq!(engine.matches_url("https://pagead2.googlesyndication.com/pagead/js"), 1);
        assert_eq!(engine.matches_url("https://facebook.net/ads/123"), 1);
        assert_eq!(engine.matches_url("https://trusted.example.com/x"), 0);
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
