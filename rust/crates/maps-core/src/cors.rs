//! CORS (mirrors `src/cors.ts`). Public routes answer any browser origin with
//! `Access-Control-Allow-Origin: *`; `ALLOWED_ORIGINS` and the helpers below
//! still gate `/embed` framing and region demand, which are not CORS.

/// Split `ALLOWED_ORIGINS` into trimmed, non-empty entries without a trailing slash.
#[must_use]
pub fn parse_allowed_origins(value: Option<&str>) -> Vec<String> {
    value
        .unwrap_or("")
        .split(',')
        .map(|s| s.trim().trim_end_matches('/').to_string())
        .filter(|s| !s.is_empty())
        .collect()
}

/// Exact match, or `https://*.example.com` to match any one-or-more-label
/// subdomain (never the bare apex, never a different suffix).
#[must_use]
pub fn is_origin_allowed(origin: &str, allowed: &[String]) -> bool {
    for entry in allowed {
        if entry == origin {
            return true;
        }
        if let Some(star) = entry.find("*.")
            && star > 0
            && entry[..star].ends_with("//")
        {
            let scheme = &entry[..star];
            let suffix = &entry[star + 1..]; // ".example.com"
            if origin.starts_with(scheme)
                && origin.ends_with(suffix)
                && origin.len() > scheme.len() + suffix.len()
                && !origin[scheme.len()..origin.len() - suffix.len()].contains('/')
            {
                return true;
            }
        }
    }
    false
}

/// `Access-Control-Allow-Origin` on every public route: read-only, no credentials.
pub const ALLOW_ORIGIN: &str = "*";
/// `Access-Control-Allow-Methods`.
pub const ALLOW_METHODS: &str = "GET, HEAD, OPTIONS";
/// `Access-Control-Expose-Headers`.
pub const EXPOSE: &str = "ETag, Content-Length, Content-Encoding";

#[cfg(test)]
mod tests {
    use super::*;

    fn allowed(s: &str) -> Vec<String> {
        parse_allowed_origins(Some(s))
    }

    #[test]
    fn parses_trims_and_drops_empties() {
        assert_eq!(
            allowed(" https://a.example/ , ,http://localhost:3000"),
            vec!["https://a.example", "http://localhost:3000"]
        );
        assert!(parse_allowed_origins(None).is_empty());
    }

    #[test]
    fn exact_and_wildcard() {
        let a = allowed("https://weather.mukoko.com,https://*.nyuchi.com");
        assert!(is_origin_allowed("https://weather.mukoko.com", &a));
        assert!(is_origin_allowed("https://maps.nyuchi.com", &a));
        assert!(is_origin_allowed("https://a.b.nyuchi.com", &a));
        assert!(
            !is_origin_allowed("https://nyuchi.com", &a),
            "never the apex"
        );
        assert!(!is_origin_allowed("https://evilnyuchi.com", &a));
        assert!(!is_origin_allowed("https://nyuchi.com.evil.example", &a));
        assert!(
            !is_origin_allowed("http://maps.nyuchi.com", &a),
            "scheme must match"
        );
        assert!(!is_origin_allowed("https://x.example/.nyuchi.com", &a));
        assert!(!is_origin_allowed("https://other.example", &a));
    }
}
