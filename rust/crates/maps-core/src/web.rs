//! Headers and policies of the static dashboard (mirrors `src/web.ts`).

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

/// The worker script `MapLibre` starts, at the exact address it asks for.
pub const MAPLIBRE_WORKER: &str =
    "/assets/vendor/maplibre-gl/6.19.0/maplibre-gl-worker.mjs?v=6.19.0";

/// The label fonts an embed will need at once (mirrors `embedFonts` in
/// `src/web.ts`).
#[must_use]
pub fn embed_fonts(center: Option<&str>, zoom: Option<&str>) -> &'static [&'static str] {
    let zoom = match zoom.map(str::trim).filter(|z| !z.is_empty()) {
        Some(z) => z.parse::<f64>().unwrap_or(0.0),
        None if center.is_some_and(|c| !c.is_empty()) => 11.0,
        None => 0.0,
    };
    if zoom >= 6.0 {
        &["Regular", "Medium", "Italic"]
    } else {
        &["Italic"]
    }
}

/// `Link` header of `/explorer/` and `/embed/`: what `MapLibre` will ask for
/// once it runs (mirrors `mapPreloads` in `src/web.ts`).
#[must_use]
pub fn map_preloads(style: Option<&str>, lang: Option<&str>, fonts: &[&str]) -> String {
    fn preload(href: &str, media: &[&str], low: bool) -> String {
        let mut out = format!("<{href}>; rel=preload; as=fetch; crossorigin");
        if !media.is_empty() {
            out.push_str(&format!("; media=\"{}\"", media.join(" and ")));
        }
        if low {
            out.push_str("; fetchpriority=low");
        }
        out
    }
    const SHARP: &str = "(min-resolution: 1.01dppx)";
    let only = style.filter(|s| matches!(*s, "light" | "dark"));
    let query = lang
        .filter(|l| !l.is_empty())
        .and_then(|l| parse_lang(Some(l)))
        .map_or_else(String::new, |l| format!("?lang={l}"));
    let mut links = vec![preload("/v1/tiles.json", &[], false)];
    for name in ["light", "dark"] {
        if only.is_some_and(|o| o != name) {
            continue;
        }
        let scheme = format!("(prefers-color-scheme: {name})");
        let theme: Vec<&str> = if only.is_some() {
            vec![]
        } else {
            vec![&scheme]
        };
        let sharp: Vec<&str> = theme.iter().copied().chain([SHARP]).collect();
        links.push(preload(
            &format!("/v1/styles/{name}.json{query}"),
            &theme,
            false,
        ));
        links.push(preload(
            &format!("/v1/sprites/{name}@2x.json"),
            &sharp,
            true,
        ));
        links.push(preload(&format!("/v1/sprites/{name}@2x.png"), &sharp, true));
    }
    links.push(preload(MAPLIBRE_WORKER, &[], true));
    for font in fonts {
        links.push(preload(
            &format!("/v1/fonts/Noto%20Sans%20{font}/0-255.pbf"),
            &[],
            true,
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
        assert_eq!(asset_cache_control("/assets/site/app.js"), CACHE_STATIC);
        assert_eq!(asset_cache_control("/assets/other/x.js"), CACHE_STATIC);
    }

    #[test]
    fn preloads_follow_the_address() {
        assert_eq!(
            map_preloads(Some("dark"), Some("sw"), &[]),
            "</v1/tiles.json>; rel=preload; as=fetch; crossorigin, \
             </v1/styles/dark.json?lang=sw>; rel=preload; as=fetch; crossorigin, \
             </v1/sprites/dark@2x.json>; rel=preload; as=fetch; crossorigin; media=\"(min-resolution: 1.01dppx)\"; fetchpriority=low, \
             </v1/sprites/dark@2x.png>; rel=preload; as=fetch; crossorigin; media=\"(min-resolution: 1.01dppx)\"; fetchpriority=low, \
             </assets/vendor/maplibre-gl/6.19.0/maplibre-gl-worker.mjs?v=6.19.0>; rel=preload; as=fetch; crossorigin; fetchpriority=low"
        );
        let open = map_preloads(Some("<x>"), Some("en>; rel=x"), &[]);
        assert_eq!(open, map_preloads(None, None, &[]));
        assert!(open.contains("light.json>; rel=preload; as=fetch; crossorigin; media=\"(prefers-color-scheme: light)\""));
        assert!(open.contains("dark.json>"));
        let fonts = embed_fonts(Some("31,-17"), None);
        assert_eq!(fonts.len(), 3);
        assert_eq!(embed_fonts(Some("31,-17"), Some("4")), ["Italic"]);
        assert_eq!(embed_fonts(None, Some("x")), ["Italic"]);
        assert!(
            map_preloads(None, None, fonts).contains("</v1/fonts/Noto%20Sans%20Medium/0-255.pbf>")
        );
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
