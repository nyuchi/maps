//! Headers and policies of the static dashboard (mirrors `src/web.ts`).

use regex_lite::Regex;
use std::sync::LazyLock;

/// Content-Security-Policy for the dashboard pages. Everything is same-origin
/// except the Cloudflare Web Analytics script, which Cloudflare adds to the
/// pages itself; no inline script, no inline style, no eval.
pub const CSP: &str = "default-src 'none'; script-src 'self' https://static.cloudflareinsights.com/beacon.min.js/; style-src 'self'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; worker-src 'self' blob:; frame-src 'self'; manifest-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/// Content-Security-Policy for `/embed/`: the dashboard's policy without
/// `frame-src` and the analytics script, and any site may frame it (`frame-ancestors *`). The page is a
/// read-only map with no forms or credentials, and its tiles are the open
/// `/v1` routes under the same rate limit. Mirrors `EMBED_CSP` in `src/web.ts`.
pub const EMBED_CSP: &str = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; worker-src 'self' blob:; manifest-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors *";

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

static IMMUTABLE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"^/assets/(?:site/[A-Za-z0-9._-]+\.[A-Za-z0-9_-]{8}\.(?:js|css|png)|vendor/[a-z0-9-]+/\d+\.\d+\.\d+/[A-Za-z0-9._-]+)$",
    )
    .expect("valid regex")
});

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
    fn embed_may_be_framed_by_any_site() {
        assert!(EMBED_CSP.ends_with("frame-ancestors *"), "{EMBED_CSP}");
        assert!(!EMBED_CSP.contains("frame-src"));
        assert!(!EMBED_CSP.contains("unsafe-"));
        assert!(!EMBED_CSP.contains("http"));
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
    fn csp_forbids_inline_and_allows_only_the_analytics_script() {
        assert!(CSP.contains("default-src 'none'") && CSP.contains("frame-ancestors 'none'"));
        assert!(!CSP.contains("unsafe-inline"));
        assert_eq!(CSP.matches("http").count(), 1);
        assert!(
            CSP.contains("script-src 'self' https://static.cloudflareinsights.com/beacon.min.js/;")
        );
    }
}
