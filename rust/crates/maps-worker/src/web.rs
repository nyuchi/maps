//! The dashboard, embed page and static files (`src/web.ts`).

use maps_core::web as policy;
use web_sys::{Headers, Response};
use worker::{Env, Request};

use crate::fault::R;
use crate::js::{self, Body};

/// What a static route adds to the asset's response.
pub enum Kind {
    Page,
    Embed,
    Asset,
    File,
}

/// The parts of a page's address that decide what its map loads first.
#[derive(Default)]
pub struct MapQuery {
    pub style: Option<String>,
    pub lang: Option<String>,
    pub center: Option<String>,
    pub zoom: Option<String>,
}

/// Serve a file from the `ASSETS` binding with the dashboard's headers.
/// `query` is the address's, for the two pages that open on a map.
pub async fn serve(
    env: &Env,
    req: &Request,
    path: &str,
    kind: Kind,
    query: MapQuery,
) -> R<Response> {
    let assets = env.assets("ASSETS")?;
    let res: Response = assets.fetch_request(req.clone()?).await?.into();
    if res.status() != 200 && res.status() != 304 {
        return Ok(js::json_error(
            404,
            "not_found",
            &[("Cache-Control", "no-store")],
        )?);
    }
    let headers = Headers::new_with_headers(&res.headers())
        .map_err(|e| worker::Error::RustError(format!("{e:?}")))?;
    let set = |k: &str, v: &str| {
        let _ = headers.set(k, v);
    };
    let preloads = match kind {
        Kind::Embed => Some(policy::map_preloads(
            query.style.as_deref(),
            query.lang.as_deref(),
            policy::embed_fonts(query.center.as_deref(), query.zoom.as_deref()),
        )),
        Kind::Page if path == "/explorer/" => {
            Some(policy::map_preloads(None, query.lang.as_deref(), &[]))
        }
        _ => None,
    };
    let (cache, extra): (&str, Vec<(&str, String)>) = match kind {
        Kind::Page => (
            policy::CACHE_HTML,
            vec![
                ("Content-Security-Policy", policy::CSP.to_string()),
                ("Referrer-Policy", "no-referrer".into()),
                ("Permissions-Policy", policy::PERMISSIONS_POLICY.into()),
                ("Cross-Origin-Opener-Policy", "same-origin".into()),
            ],
        ),
        Kind::Embed => (
            policy::CACHE_HTML,
            vec![
                ("Content-Security-Policy", policy::EMBED_CSP.into()),
                ("Referrer-Policy", "no-referrer".into()),
                (
                    "Permissions-Policy",
                    policy::EMBED_PERMISSIONS_POLICY.into(),
                ),
                ("Cross-Origin-Resource-Policy", "cross-origin".into()),
            ],
        ),
        Kind::Asset => (
            policy::asset_cache_control(path),
            if policy::asset_varies(path) {
                vec![("Vary", "Accept-Encoding".into())]
            } else {
                vec![]
            },
        ),
        Kind::File => (policy::CACHE_STATIC, vec![]),
    };
    set("Cache-Control", cache);
    set("X-Content-Type-Options", "nosniff");
    set("Cross-Origin-Resource-Policy", "same-origin");
    for (k, v) in extra {
        set(k, &v);
    }
    if let Some(link) = preloads {
        set("Link", &link);
    }
    let body = res.body().map_or(Body::Empty, Body::Stream);
    Ok(js::build_with(res.status(), "", headers, body, false)?)
}
