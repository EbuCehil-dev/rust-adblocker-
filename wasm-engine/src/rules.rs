//! Rule compilation and management.
//!
//! This module is reserved for future use:
//! - Loading rules from disk via WebExtension storage API
//! - Brotli-compressed rule set handling
//! - Rule hot-reload without page restart

/// Parse a raw ad-block rule text into a list of block patterns.
///
/// For now this is a thin wrapper — the actual parsing lives in
/// `lib.rs` (`AdBlockEngine::compile_rule`).
#[allow(dead_code)]
pub fn parse_rules(raw: &str) -> Vec<String> {
    raw.lines()
        .filter(|l| {
            let t = l.trim();
            !t.is_empty() && !t.starts_with('!') && !t.starts_with('[')
        })
        .map(|l| l.trim().to_string())
        .collect()
}
