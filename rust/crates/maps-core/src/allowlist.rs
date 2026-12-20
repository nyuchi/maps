//! The region-demand allow-list document kept in KV (mirrors `src/allowlist.ts`).
//!
//! The KV key `origins` holds `{ "version": 1, "origins": [{ "origin": "...",
//! "type": "internal" | "partner" | "project", "note": "..." }] }`. Entries with
//! a malformed origin or an unknown type are dropped; a document of the wrong
//! shape, or with no valid entry, gives `None` so the caller falls back to
//! `ALLOWED_ORIGINS`.

use regex_lite::Regex;
use serde_json::Value;
use std::sync::LazyLock;

/// The KV key that holds the list.
pub const KEY: &str = "origins";
/// Milliseconds an isolate keeps the list before reading KV again.
pub const TTL_MS: f64 = 300_000.0;
/// The kinds of site on the list.
pub const TYPES: [&str; 3] = ["internal", "partner", "project"];

static ORIGIN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^https?://(?:\*\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*(?::\d{1,5})?$")
        .expect("valid regex")
});

/// The valid origins of the document, or `None` when it has none.
#[must_use]
pub fn parse(text: Option<&str>) -> Option<Vec<String>> {
    let doc: Value = serde_json::from_str(text?).ok()?;
    let mut out = Vec::new();
    for item in doc.get("origins")?.as_array()? {
        let Some(origin) = item.get("origin").and_then(Value::as_str) else {
            continue;
        };
        let origin = origin.trim().trim_end_matches('/');
        let typ = item.get("type").and_then(Value::as_str).unwrap_or("");
        if ORIGIN.is_match(origin) && TYPES.contains(&typ) {
            out.push(origin.to_string());
        }
    }
    if out.is_empty() { None } else { Some(out) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_valid_typed_entries_only() {
        let doc = r#"{"version":1,"origins":[
            {"origin":"https://kweli.mukoko.com","type":"internal","note":"Kweli"},
            {"origin":"https://www.iconic-expeditions.com/","type":"partner"},
            {"origin":"https://x.test;script-src *","type":"project"},
            {"origin":"https://y.test","type":"friend"},
            {"type":"project"}
        ]}"#;
        assert_eq!(
            parse(Some(doc)),
            Some(vec![
                "https://kweli.mukoko.com".to_string(),
                "https://www.iconic-expeditions.com".to_string()
            ])
        );
    }

    #[test]
    fn falls_back_on_nothing_usable() {
        assert_eq!(parse(None), None);
        assert_eq!(parse(Some("not json")), None);
        assert_eq!(parse(Some(r#"{"origins":{}}"#)), None);
        assert_eq!(parse(Some(r#"{"origins":[]}"#)), None);
    }
}
