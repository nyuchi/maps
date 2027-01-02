//! Headers and policies of the static dashboard (mirrors `src/web.ts`).

use crate::styles::STYLE_NAMES;
use crate::validate::parse_lang;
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

/// What a map page tells this service about itself: its origin, never its
/// address, which holds an embed's centre, pins and label (mirrors
/// `REFERRER_POLICY` in `src/web.ts`).
pub const REFERRER_POLICY: &str = "strict-origin";

/// The HTML names hashed assets, so a short life is enough and safe.
pub const CACHE_HTML: &str = "public, max-age=60, must-revalidate";
/// Content-addressed (hash or version in the path): never changes.
pub const CACHE_IMMUTABLE: &str = "public, max-age=31536000, immutable";
/// favicons, robots.txt, llms.txt: stable names, slow to change.
pub const CACHE_STATIC: &str = "public, max-age=86400";

/// The dashboard pages, each a directory index built by `site/`.
pub const PAGES: [&str; 7] = [
    "/",
    "/explorer/",
    "/endpoints/",
    "/embed-builder/",
    "/docs/",
    "/status/",
    "/privacy/",
];

/// `Permissions-Policy` of a dashboard page.
pub const PERMISSIONS_POLICY: &str =
    "geolocation=(self), camera=(), microphone=(), payment=(), usb=()";
/// `Permissions-Policy` of the embed page.
pub const EMBED_PERMISSIONS_POLICY: &str =
    "geolocation=(), camera=(), microphone=(), payment=(), usb=()";

static IMMUTABLE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"^/assets/(?:site/[A-Za-z0-9._-]+\.[A-Za-z0-9_-]{8}\.(?:js|css|png|svg)|vendor/[a-z0-9-]+/\d+\.\d+\.\d+/[A-Za-z0-9._-]+)$",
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

static COMPRESSED: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^/assets/(?:vendor/.+\.(?:mjs|css)|site/.+\.css)$").expect("valid regex")
});

/// Whether an asset also exists compressed (`<name>.br`), so its answer varies
/// on `Accept-Encoding`. Only the TypeScript Worker sends that copy: it is the
/// same file, smaller on the way.
#[must_use]
pub fn asset_varies(path: &str) -> bool {
    COMPRESSED.is_match(path)
}

/// `Link` header of `/explorer/` and `/embed/`: the `TileJSON` and the style,
/// which `MapLibre` asks for only once it runs (mirrors `mapPreloads` in
/// `src/web.ts`).
#[must_use]
pub fn map_preloads(style: Option<&str>, lang: Option<&str>) -> String {
    let only = STYLE_NAMES.into_iter().find(|n| Some(*n) == style);
    let query = lang
        .filter(|l| !l.is_empty())
        .and_then(|l| parse_lang(Some(l)))
        .map_or_else(String::new, |l| format!("?lang={l}"));
    let mut links = vec![format!(
        "</v1/tiles.json>; rel=preload; as=fetch; crossorigin; referrerpolicy={REFERRER_POLICY}"
    )];
    for name in only.map_or(vec!["light", "dark"], |o| vec![o]) {
        let media = if only.is_some() {
            String::new()
        } else {
            format!("; media=\"(prefers-color-scheme: {name})\"")
        };
        links.push(format!(
            "</v1/styles/{name}.json{query}>; rel=preload; as=fetch; crossorigin; referrerpolicy={REFERRER_POLICY}{media}"
        ));
    }
    links.join(", ")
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
        assert_eq!(
            asset_cache_control("/assets/site/coverage-light.abcd1234.svg"),
            CACHE_IMMUTABLE
        );
        assert_eq!(asset_cache_control("/assets/site/app.js"), CACHE_STATIC);
        assert_eq!(asset_cache_control("/assets/other/x.js"), CACHE_STATIC);
    }

    #[test]
    fn preloads_follow_the_address() {
        assert_eq!(
            map_preloads(Some("dark"), Some("sw")),
            "</v1/tiles.json>; rel=preload; as=fetch; crossorigin; referrerpolicy=strict-origin, \
             </v1/styles/dark.json?lang=sw>; rel=preload; as=fetch; crossorigin; referrerpolicy=strict-origin"
        );
        let open = map_preloads(Some("<x>"), Some("en>; rel=x"));
        assert_eq!(open, map_preloads(None, None));
        assert!(open.contains("light.json>; rel=preload; as=fetch; crossorigin; referrerpolicy=strict-origin; media=\"(prefers-color-scheme: light)\""));
        assert!(open.contains("dark.json>"));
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
