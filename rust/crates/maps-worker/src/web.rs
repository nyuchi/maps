//! The dashboard, embed page and static files (`src/web.ts`).

use maps_core::web as policy;
use web_sys::{Headers, Response};
use worker::{Env, Request};

use crate::config::Config;
use crate::fault::R;
use crate::js::{self, Body};

/// What a static route adds to the asset's response.
pub enum Kind {
    Page,
    Embed,
    Asset,
    File,
}

/// Serve a file from the `ASSETS` binding with the dashboard's headers.
pub async fn serve(env: &Env, cfg: &Config, req: &Request, path: &str, kind: Kind) -> R<Response> {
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
                (
                    "Content-Security-Policy",
                    policy::embed_csp(cfg.allowed_origins.as_deref()),
                ),
                ("Referrer-Policy", "no-referrer".into()),
                (
                    "Permissions-Policy",
                    policy::EMBED_PERMISSIONS_POLICY.into(),
                ),
                ("Cross-Origin-Resource-Policy", "cross-origin".into()),
            ],
        ),
        Kind::Asset => (policy::asset_cache_control(path), vec![]),
        Kind::File => (policy::CACHE_STATIC, vec![]),
    };
    set("Cache-Control", cache);
    set("X-Content-Type-Options", "nosniff");
    set("Cross-Origin-Resource-Policy", "same-origin");
    for (k, v) in extra {
        set(k, &v);
    }
    let body = res.body().map_or(Body::Empty, Body::Stream);
    Ok(js::build_with(res.status(), "", headers, body, false)?)
}
