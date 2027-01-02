//! Shared HTTP constants and helpers (cache policies, ETags, base URL).

use sha2::{Digest, Sha256};

/// Tiles are immutable between archive refreshes: cache for a long time.
pub const CACHE_TILE: &str =
    "public, max-age=86400, s-maxage=2592000, stale-while-revalidate=86400";
/// A tile the archive does not hold; short so a refresh shows up soon.
pub const CACHE_EMPTY: &str = "public, max-age=3600, s-maxage=86400";
/// Out of range or unknown: cache briefly, never forever.
pub const CACHE_MISS: &str = "public, max-age=300, s-maxage=3600";
/// Styles, TileJSON, sprites, fonts: change on our releases only.
pub const CACHE_ASSET: &str = "public, max-age=3600, s-maxage=86400, stale-while-revalidate=86400";
/// What is stored: an area can be added or refreshed at any time.
pub const CACHE_COVERAGE: &str = "public, max-age=300";
/// Never stored.
pub const NO_STORE: &str = "no-store";

/// The public origin used in TileJSON and styles: `PUBLIC_BASE_URL` when it
/// is a valid https (or loopback) origin with no path, else the request's.
#[must_use]
pub fn base_url(configured: Option<&str>, request_url: &str) -> String {
    if let Some(raw) = configured {
        let trimmed = raw.trim().trim_end_matches('/');
        if !trimmed.is_empty()
            && let Some(origin) = valid_origin(trimmed)
        {
            return origin;
        }
    }
    origin_of(request_url).unwrap_or_default()
}

/// `scheme://host[:port]` of a URL, lower-cased scheme and host, default
/// port dropped (the `URL.origin` of the web platform).
#[must_use]
pub fn origin_of(url: &str) -> Option<String> {
    let (scheme, rest) = url.split_once("://")?;
    let scheme = scheme.to_ascii_lowercase();
    let authority_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let authority = &rest[..authority_end];
    let authority = authority.rsplit_once('@').map_or(authority, |(_, h)| h);
    if authority.is_empty() {
        return None;
    }
    let authority = authority.to_ascii_lowercase();
    let default = match scheme.as_str() {
        "https" => Some(":443"),
        "http" => Some(":80"),
        _ => None,
    };
    let authority = match default {
        Some(d) => authority.strip_suffix(d).unwrap_or(&authority).to_string(),
        None => authority,
    };
    Some(format!("{scheme}://{authority}"))
}

fn valid_origin(configured: &str) -> Option<String> {
    let (scheme, rest) = configured.split_once("://")?;
    let scheme = scheme.to_ascii_lowercase();
    // A path, query or fragment makes it not an origin (`u.pathname === "/"`).
    if rest.contains(['/', '?', '#']) {
        return None;
    }
    let host = rest.rsplit_once('@').map_or(rest, |(_, h)| h);
    let bare = host.split(':').next().unwrap_or("").to_ascii_lowercase();
    let local = bare == "localhost" || bare == "127.0.0.1";
    if scheme == "https" || (scheme == "http" && local) {
        return origin_of(configured);
    }
    None
}

/// True when an `If-None-Match` header lists (or wildcards) this `ETag`.
#[must_use]
pub fn etag_matches(header: Option<&str>, etag: &str) -> bool {
    let Some(header) = header else { return false };
    if header.trim() == "*" {
        return true;
    }
    let bare = etag.strip_prefix("W/").unwrap_or(etag);
    header
        .split(',')
        .map(|t| {
            let t = t.trim();
            t.strip_prefix("W/").unwrap_or(t)
        })
        .any(|t| t == bare)
}

/// The first 12 bytes of the SHA-256 of `text`, as 24 hex characters.
#[must_use]
pub fn content_hash(text: &str) -> String {
    let digest = Sha256::digest(text.as_bytes());
    hex(&digest[..12])
}

/// What the per-client limits count (`src/clientkey.ts`): the address for
/// IPv4, also when written as IPv6, and the /64 network for IPv6.
#[must_use]
pub fn client_key(ip: &str) -> String {
    let Ok(v6) = ip.parse::<std::net::Ipv6Addr>() else {
        return ip.to_string();
    };
    if let Some(v4) = v6.to_ipv4_mapped() {
        return v4.to_string();
    }
    let [a, b, c, d, ..] = v6.segments();
    format!("{a:x}:{b:x}:{c:x}:{d:x}::/64")
}

/// Lower-case hex.
#[must_use]
pub fn hex(bytes: &[u8]) -> String {
    use std::fmt::Write;
    bytes.iter().fold(String::new(), |mut out, b| {
        let _ = write!(out, "{b:02x}");
        out
    })
}

/// Strong `ETag` of a JSON body: `"<24 hex>"`.
#[must_use]
pub fn json_etag(text: &str) -> String {
    format!("\"{}\"", content_hash(text))
}

/// The JSON error body: `{"error":"<code>"}`.
#[must_use]
pub fn error_body(code: &str) -> String {
    crate::json::to_string(&crate::json::object([("error", code.into())]))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base_url_prefers_a_valid_configured_origin() {
        let req = "https://other.example/v1/tiles.json";
        assert_eq!(
            base_url(Some("https://maps.nyuchi.com/"), req),
            "https://maps.nyuchi.com"
        );
        assert_eq!(
            base_url(Some("http://localhost:8787"), req),
            "http://localhost:8787"
        );
        // http on a real host, a path, or garbage fall back to the request.
        assert_eq!(
            base_url(Some("http://maps.nyuchi.com"), req),
            "https://other.example"
        );
        assert_eq!(
            base_url(Some("https://maps.nyuchi.com/x"), req),
            "https://other.example"
        );
        assert_eq!(base_url(Some("nope"), req), "https://other.example");
        assert_eq!(base_url(None, req), "https://other.example");
        assert_eq!(base_url(Some("  "), req), "https://other.example");
    }

    #[test]
    fn origin_drops_default_ports() {
        assert_eq!(
            origin_of("https://A.example:443/x").as_deref(),
            Some("https://a.example")
        );
        assert_eq!(
            origin_of("http://a.example:8080/x").as_deref(),
            Some("http://a.example:8080")
        );
    }

    #[test]
    fn etag_matching_handles_lists_weak_tags_and_wildcards() {
        assert!(etag_matches(Some("*"), "\"a\""));
        assert!(etag_matches(Some("\"x\", W/\"a\""), "\"a\""));
        assert!(etag_matches(Some("\"a\""), "W/\"a\""));
        assert!(!etag_matches(Some("\"b\""), "\"a\""));
        assert!(!etag_matches(None, "\"a\""));
    }

    #[test]
    fn client_key_groups_ipv6_by_network() {
        for (ip, key) in [
            ("203.0.113.7", "203.0.113.7"),
            ("::ffff:203.0.113.7", "203.0.113.7"),
            ("2001:db8:1:2:3:4:5:6", "2001:db8:1:2::/64"),
            ("2001:0DB8:0001:0002::1", "2001:db8:1:2::/64"),
            ("2001:db8::1", "2001:db8:0:0::/64"),
            ("2001:db8:1::4:5:6:7", "2001:db8:1:0::/64"),
            ("::1", "0:0:0:0::/64"),
        ] {
            assert_eq!(client_key(ip), key);
        }
    }

    #[test]
    fn json_etag_is_the_sha256_prefix() {
        // sha256("") = e3b0c44298fc1c149afbf4c8...
        assert_eq!(json_etag(""), "\"e3b0c44298fc1c149afbf4c8\"");
    }
}
