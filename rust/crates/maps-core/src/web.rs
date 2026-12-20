//! Headers and policies of the static dashboard (mirrors `src/web.ts`).

use regex_lite::Regex;
use std::sync::LazyLock;

use crate::cors::parse_allowed_origins;

/// Content-Security-Policy for the dashboard pages. Everything is same-origin;
/// no inline script, no inline style, no eval, no third-party origin.
pub const CSP: &str = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; worker-src 'self' blob:; frame-src 'self'; manifest-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/// The HTML names hashed assets, so a short life is enough and safe.
pub const CACHE_HTML: &str = "public, max-age=60, must-revalidate";
/// Content-addressed (hash or version in the path): never changes.
pub const CACHE_IMMUTABLE: &str = "public, max-age=31536000, immutable";
/// favicons, robots.txt, llms.txt: stable names, slow to change.
pub const CACHE_STATIC: &str = "public, max-age=86400";

/// The dashboard pages, each a directory index built by `site/`.
pub const PAGES: [&str; 6] = [
    "/",
    "/explorer/",
    "/endpoints/",
    "/embed-builder/",
    "/docs/",
    "/status/",
];

/// `Permissions-Policy` of a dashboard page.
pub const PERMISSIONS_POLICY: &str =
    "geolocation=(self), camera=(), microphone=(), payment=(), usb=()";
/// `Permissions-Policy` of the embed page.
pub const EMBED_PERMISSIONS_POLICY: &str =
    "geolocation=(), camera=(), microphone=(), payment=(), usb=()";

static SOURCE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^https?://(?:\*\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*(?::\d{1,5})?$")
        .expect("valid regex")
});

static IMMUTABLE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"^/assets/(?:site/[A-Za-z0-9._-]+\.[A-Za-z0-9_-]{8}\.(?:js|css|png)|vendor/[a-z0-9-]+/\d+\.\d+\.\d+/[A-Za-z0-9._-]+)$",
    )
    .expect("valid regex")
});

/// `ALLOWED_ORIGINS` entries that are valid CSP host-sources: anything else (a
/// path, a space, a semicolon) is dropped, so a bad entry cannot add a
/// directive or widen the policy.
#[must_use]
pub fn frame_sources(value: Option<&str>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for o in parse_allowed_origins(value) {
        if SOURCE.is_match(&o) && !out.contains(&o) {
            out.push(o);
        }
    }
    out
}

/// Content-Security-Policy for `/embed/`: the dashboard's policy without
/// `frame-src`, with `frame-ancestors` as the one gate for who may embed it.
#[must_use]
pub fn embed_csp(allowed_origins: Option<&str>) -> String {
    let mut ancestors = vec!["'self'".to_string()];
    ancestors.extend(frame_sources(allowed_origins));
    [
        "default-src 'none'",
        "script-src 'self'",
        "style-src 'self'",
        "img-src 'self' data: blob:",
        "font-src 'self'",
        "connect-src 'self'",
        "worker-src 'self' blob:",
        "manifest-src 'none'",
        "base-uri 'none'",
        "form-action 'none'",
        &format!("frame-ancestors {}", ancestors.join(" ")),
    ]
    .join("; ")
}

/// Cache policy of a `/assets/*` path.
#[must_use]
pub fn asset_cache_control(path: &str) -> &'static str {
    if IMMUTABLE.is_match(path) {
        CACHE_IMMUTABLE
    } else {
        CACHE_STATIC
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn embed_ancestors_come_only_from_valid_allowed_origins() {
        let csp = embed_csp(Some(
            "https://a.example,https://*.b.example, https://evil.example; script-src *,http://c.example:8080,https://d.example/path",
        ));
        assert!(
            csp.ends_with(
                "frame-ancestors 'self' https://a.example https://*.b.example http://c.example:8080"
            ),
            "{csp}"
        );
        assert!(!csp.contains("frame-src"));
        assert_eq!(
            embed_csp(None).rsplit("; ").next().unwrap(),
            "frame-ancestors 'self'"
        );
    }

    #[test]
    fn immutable_only_for_hashed_or_versioned_paths() {
        assert_eq!(
            asset_cache_control("/assets/site/app.abcd1234.js"),
            CACHE_IMMUTABLE
        );
        assert_eq!(
            asset_cache_control("/assets/vendor/maplibre-gl/6.19.0/maplibre-gl.js"),
            CACHE_IMMUTABLE
        );
        assert_eq!(asset_cache_control("/assets/site/app.js"), CACHE_STATIC);
        assert_eq!(asset_cache_control("/assets/other/x.js"), CACHE_STATIC);
    }

    #[test]
    fn csp_forbids_inline_and_third_parties() {
        assert!(CSP.contains("default-src 'none'") && CSP.contains("frame-ancestors 'none'"));
        assert!(!CSP.contains("unsafe-inline") && !CSP.contains("http"));
    }
}
