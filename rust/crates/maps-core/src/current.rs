//! The live-archive pointer (mirrors `src/current.ts`).
//!
//! `tiles/current.json` names the base-map archive the Worker serves and the
//! version that keys its cached tiles. The weekly refresh rewrites it after a
//! new archive has been checked; with no pointer the vars `TILES_KEY` and
//! `TILES_VERSION` apply as before.

use serde_json::Value;

/// The default object key of the pointer.
pub const DEFAULT_POINTER_KEY: &str = "tiles/current.json";

/// Largest pointer object read, in bytes.
pub const POINTER_MAX_BYTES: u64 = 64 * 1024;

/// Milliseconds a pointer is held in memory per isolate.
pub const POINTER_TTL_MS: f64 = 60_000.0;

/// An archive and the version that keys its cached tiles.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CurrentArchive {
    pub key: String,
    pub version: String,
}

/// The pointer object. Only `key` and `version` change what is served.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Pointer {
    pub live: CurrentArchive,
    pub build: Option<String>,
    pub updated: Option<String>,
    pub previous: Option<CurrentArchive>,
}

fn is_part_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '.' || c == '_' || c == '-'
}

/// A relative key under `tiles/` ending `.pmtiles`, with no empty, `.` or
/// `..` part (the TypeScript `KEY_RE` plus its segment check).
#[must_use]
pub fn valid_key(key: &str) -> bool {
    let Some(rest) = key.strip_prefix("tiles/") else {
        return false;
    };
    let file = rest.rsplit('/').next().unwrap_or("");
    if !file.ends_with(".pmtiles") || file.len() <= ".pmtiles".len() {
        return false;
    }
    rest.split('/').all(|part| {
        !part.is_empty() && part != "." && part != ".." && part.chars().all(is_part_char)
    })
}

/// 1 to 64 characters of `[A-Za-z0-9._-]`.
#[must_use]
pub fn valid_version(v: &str) -> bool {
    (1..=64).contains(&v.len()) && v.chars().all(is_part_char)
}

fn archive_of(v: &Value) -> Option<CurrentArchive> {
    let obj = v.as_object()?;
    let key = obj.get("key")?.as_str()?;
    let version = obj.get("version")?.as_str()?;
    (valid_key(key) && valid_version(version)).then(|| CurrentArchive {
        key: key.to_string(),
        version: version.to_string(),
    })
}

/// Strict parse: `None` for anything that is not a valid pointer.
#[must_use]
pub fn parse_pointer(text: &str) -> Option<Pointer> {
    let raw: Value = serde_json::from_str(text).ok()?;
    let live = archive_of(&raw)?;
    let obj = raw.as_object()?;
    let text_of = |k: &str| obj.get(k).and_then(Value::as_str).map(str::to_string);
    Some(Pointer {
        live,
        build: text_of("build"),
        updated: text_of("updated"),
        previous: obj.get("previous").and_then(archive_of),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pointer(key: &str, version: &str) -> String {
        serde_json::json!({
            "key": key,
            "version": version,
            "build": "20261220",
            "updated": "2026-12-21T03:40:00Z",
            "previous": {"key": "tiles/nyuchi-maps.pmtiles", "version": "2"},
        })
        .to_string()
    }

    #[test]
    fn parses_a_well_formed_pointer() {
        let p = parse_pointer(&pointer("tiles/basemap/20261220.pmtiles", "b20261220")).unwrap();
        assert_eq!(p.live.key, "tiles/basemap/20261220.pmtiles");
        assert_eq!(p.live.version, "b20261220");
        assert_eq!(p.build.as_deref(), Some("20261220"));
        assert_eq!(
            p.previous,
            Some(CurrentArchive {
                key: "tiles/nyuchi-maps.pmtiles".into(),
                version: "2".into()
            })
        );
    }

    #[test]
    fn rejects_bad_pointers() {
        for text in [
            "{".to_string(),
            "[]".to_string(),
            r#"{"version":"1"}"#.to_string(),
            r#"{"key":"tiles/a.pmtiles"}"#.to_string(),
            pointer("fonts/a.pmtiles", "1"),
            pointer("tiles/a.json", "1"),
            pointer("tiles/../a.pmtiles", "1"),
            pointer("tiles/./a.pmtiles", "1"),
            pointer("/tiles/a.pmtiles", "1"),
            pointer("tiles//a.pmtiles", "1"),
            pointer("tiles/a/.pmtiles", "1"),
            pointer("tiles/a.pmtiles", ""),
            pointer("tiles/a.pmtiles", "a b"),
            pointer("tiles/a.pmtiles", "a&r=x"),
        ] {
            assert!(parse_pointer(&text).is_none(), "accepted {text}");
        }
    }

    #[test]
    fn drops_an_invalid_previous() {
        let text = r#"{"key":"tiles/a.pmtiles","version":"1","previous":{"key":"x"}}"#;
        let p = parse_pointer(text).unwrap();
        assert!(p.previous.is_none());
    }
}
