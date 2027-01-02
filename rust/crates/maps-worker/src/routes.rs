//! The request pipeline and every route.

use std::cell::{Cell, RefCell};
use std::collections::HashMap;

use maps_core::cors;
use maps_core::coverage::coverage;
use maps_core::current::CurrentArchive;
use maps_core::http::{
    CACHE_ASSET, CACHE_COVERAGE, CACHE_EMPTY, CACHE_MISS, CACHE_TILE, NO_STORE, base_url,
    error_body, etag_matches,
};
use maps_core::manifest::{Classification, classify};
use maps_core::originauth::{self, KeyRing, Mode, NonceTable, Verdict};
use maps_core::pmtiles::{self, Archive, Caches, Header, content_type, tile_encoding};
use maps_core::sources;
use maps_core::tilejson::{self, DEFAULT_SOURCE_ID};
use maps_core::validate::{
    TileRequest, is_name, parse_font_range, parse_font_stack, parse_lang, parse_sprite_file,
    parse_style_file, parse_tile,
};
use maps_core::{grid, styles, web as policy};
use serde_json::{Value, json};
use web_sys::{Headers, Response};
use worker::{Context, Env, Request, Url};

use crate::config::{self, Config};
use crate::fault::{Fault, R};
use crate::js::{self, Body, json_error, json_response};
use crate::r2::R2Source;
use crate::regions;
use crate::web::{self, Kind, MapQuery};
use crate::{edge, log_error, log_event};

const OPENAPI_JSON: &str = include_str!("../../maps-core/golden/openapi.json");
/// The cache lifetime of a tile that the archive does not hold in a region.
const CACHE_FALLBACK: &str = "public, max-age=30, s-maxage=60";
/// An upstream tile: short, so a stored region replaces it soon.
const CACHE_UPSTREAM: &str = "public, max-age=60, s-maxage=120";

thread_local! {
    static ARCHIVES: &'static Caches = Box::leak(Box::new(Caches::default()));
    static NONCES: RefCell<NonceTable> = RefCell::new(NonceTable::default());
    static RING: RefCell<Option<(String, KeyRing)>> = const { RefCell::new(None) };
    static LAYERS: RefCell<HashMap<String, Option<Vec<Value>>>> = RefCell::new(HashMap::new());
}

fn caches() -> &'static Caches {
    ARCHIVES.with(|c| *c)
}

fn key_ring(source: &str) -> KeyRing {
    RING.with(|r| {
        let mut slot = r.borrow_mut();
        match slot.as_ref() {
            Some((s, ring)) if s == source => ring.clone(),
            _ => {
                let ring = KeyRing::parse(source);
                *slot = Some((source.to_string(), ring.clone()));
                ring
            }
        }
    })
}

/// Hono's `tryDecode`: decode each run of `%XX`, leaving an undecodable run as is.
fn decode_component(s: &str) -> String {
    if !s.contains('%') {
        return s.to_string();
    }
    let bytes = s.as_bytes();
    let is_escape = |i: usize| {
        bytes.get(i) == Some(&b'%')
            && bytes.get(i + 1).is_some_and(u8::is_ascii_hexdigit)
            && bytes.get(i + 2).is_some_and(u8::is_ascii_hexdigit)
    };
    let mut out = String::with_capacity(s.len());
    let mut i = 0;
    while i < bytes.len() {
        if is_escape(i) {
            let start = i;
            let mut raw = Vec::new();
            while is_escape(i) {
                raw.push(u8::from_str_radix(&s[i + 1..i + 3], 16).unwrap_or(0));
                i += 3;
            }
            match String::from_utf8(raw) {
                Ok(t) => out.push_str(&t),
                Err(_) => out.push_str(&s[start..i]),
            }
        } else {
            let ch = s[i..].chars().next().unwrap_or('\u{fffd}');
            out.push(ch);
            i += ch.len_utf8();
        }
    }
    out
}

/// The per-request state.
struct App {
    env: Env,
    ctx: Context,
    cfg: Config,
    req: Request,
    url: Url,
    method: String,
    /// A verified X-Nyuchi-Origin signature: not held to the per-IP limit
    /// (src/ratelimit.ts).
    origin_verified: Cell<bool>,
}

/// Entry point: the whole pipeline for one request.
pub async fn handle(req: Request, env: Env, ctx: Context) -> worker::Result<Response> {
    let cfg = match config::get(&env) {
        Ok(c) => c,
        Err(problems) => {
            log_error("maps.misconfigured", json!({"problems": problems}));
            return json_error(500, "misconfigured", &[]);
        }
    };
    let url = req.url()?;
    let method = req.method().to_string().to_ascii_uppercase();
    let app = App {
        env,
        ctx,
        cfg,
        req,
        url,
        method,
        origin_verified: Cell::new(false),
    };
    // The web_sys response itself, not worker::Response: converting would lose
    // encodeBody "manual" and the runtime would gzip the tile bytes again.
    app.run().await
}

impl App {
    fn header(&self, name: &str) -> Option<String> {
        self.req.headers().get(name).ok().flatten()
    }

    /// The per-IP limit, skipped for a verified signed caller: server-side
    /// callers share egress addresses (src/ratelimit.ts).
    async fn check_rate_limit(&self) -> R<Option<Response>> {
        if self.origin_verified.get() {
            return Ok(None);
        }
        edge::check_rate_limit(&self.env, &self.req).await
    }

    fn path(&self) -> &str {
        self.url.path()
    }

    /// What a page address says about its map, for its preloads.
    fn map_query(&self) -> MapQuery {
        let first = |name: &str| {
            self.url
                .query_pairs()
                .find(|(k, _)| k == name)
                .map(|(_, v)| v.into_owned())
        };
        MapQuery {
            style: first("style"),
            lang: first("lang"),
        }
    }

    /// `target` for origin auth: path plus query as received.
    fn target(&self) -> String {
        match self.url.query() {
            Some(q) => format!("{}?{q}", self.url.path()),
            None => self.url.path().to_string(),
        }
    }

    async fn run(&self) -> worker::Result<Response> {
        // Open CORS (mirrors src/cors.ts): every public route is read-only and
        // credential-free, so any browser origin may read it. The builder's
        // /internal routes are server to server and get no CORS headers.
        let open_cors = !self.path().starts_with("/internal/");

        if self.method == "OPTIONS" && open_cors {
            let acrh = self
                .header("Access-Control-Request-Headers")
                .unwrap_or_default();
            return js::response(
                204,
                &[
                    ("Access-Control-Allow-Origin", cors::ALLOW_ORIGIN),
                    ("Access-Control-Allow-Methods", cors::ALLOW_METHODS),
                    ("Access-Control-Allow-Headers", &acrh),
                    ("Access-Control-Max-Age", "86400"),
                    ("Vary", "Access-Control-Request-Headers"),
                ],
                Body::Empty,
            );
        }

        let mut res = self.after_cors().await?;

        // HEAD runs the GET handler and drops the body (as Hono does).
        if self.method == "HEAD" {
            let h = Headers::new_with_headers(&res.headers())
                .map_err(|e| worker::Error::RustError(format!("{e:?}")))?;
            res = js::build_with(res.status(), &res.status_text(), h, Body::Empty, false)?;
        }

        // Rebuild: responses from the Cache API have immutable headers.
        let res = js::rebuild(&res)?;
        if open_cors {
            let _ = res
                .headers()
                .set("Access-Control-Allow-Origin", cors::ALLOW_ORIGIN);
            let _ = res
                .headers()
                .set("Access-Control-Expose-Headers", cors::EXPOSE);
        }
        Ok(res)
    }

    async fn after_cors(&self) -> worker::Result<Response> {
        let path = self.path().to_string();
        let is_v1 = path == "/v1" || path.starts_with("/v1/");
        let mut log_verdict: Option<&'static str> = None;

        if is_v1 {
            let (mode, bad) = originauth::mode(self.cfg.origin_auth.as_deref());
            if bad {
                log_error("origin_auth_bad_mode", json!({"mode": "enforce"}));
            }
            if mode != Mode::Off {
                let verdict = self.verify_origin();
                self.log_origin_auth(mode, &verdict, &path);
                if matches!(verdict, Verdict::Ok { .. }) {
                    self.origin_verified.set(true);
                }
                if mode == Mode::Enforce {
                    if !matches!(verdict, Verdict::Ok { .. }) {
                        return js::response(
                            401,
                            &[
                                ("Content-Type", "application/problem+json"),
                                ("Cache-Control", "no-store"),
                                ("WWW-Authenticate", originauth::WWW_AUTHENTICATE),
                            ],
                            Body::Text(originauth::unauthorized_body()),
                        );
                    }
                } else {
                    log_verdict = Some(verdict.result());
                }
            }
        }

        let res = match self.route(&path).await {
            Ok(r) => r,
            Err(fault) => self.on_error(&path, fault)?,
        };

        if let Some(result) = log_verdict {
            let res = js::rebuild(&res)?;
            let _ = res.headers().set(originauth::RESULT_HEADER, result);
            return Ok(res);
        }
        Ok(res)
    }

    fn verify_origin(&self) -> Verdict {
        let ring = key_ring(self.cfg.origin_auth_keys.as_deref().unwrap_or(""));
        let window = originauth::window_seconds(self.cfg.origin_auth_window_seconds.as_deref());
        let now = (regions::now_ms() / 1000.0).floor();
        let header = self.header(originauth::ORIGIN_HEADER);
        NONCES.with(|n| {
            originauth::verify(
                header.as_deref(),
                &self.method,
                &self.target(),
                &ring,
                window,
                now,
                &mut n.borrow_mut(),
            )
        })
    }

    fn log_origin_auth(&self, mode: Mode, verdict: &Verdict, path: &str) {
        let mut v = json!({
            "mode": match mode { Mode::Off => "off", Mode::Log => "log", Mode::Enforce => "enforce" },
            "result": verdict.result(),
        });
        match verdict {
            Verdict::Invalid(r) => v["reason"] = r.as_str().into(),
            Verdict::Ok { kid } => v["kid"] = kid.as_str().into(),
            Verdict::Missing => {}
        }
        v["method"] = self.method.as_str().into();
        v["route"] = originauth::route_class(path).into();
        log_event("origin_auth", v);
    }

    fn on_error(&self, path: &str, fault: Fault) -> worker::Result<Response> {
        match fault {
            Fault::ArchiveMissing(m) => {
                log_error("maps.archive_missing", json!({"message": m}));
                js::json_error(503, "archive_unavailable", &[])
            }
            Fault::UnsupportedCompression(m) => {
                log_error("maps.unsupported_compression", json!({"message": m}));
                js::json_error(500, "unsupported_tile_compression", &[])
            }
            Fault::Other(m) => {
                log_error("maps.unhandled", json!({"path": path, "error": m}));
                js::json_error(500, "internal_error", &[])
            }
        }
    }

    async fn route(&self, path: &str) -> R<Response> {
        let get = self.method == "GET" || self.method == "HEAD";
        if get {
            match path {
                "/health" => {
                    return Ok(js::response(
                        200,
                        &[
                            ("Content-Type", "application/json"),
                            ("Cache-Control", NO_STORE),
                        ],
                        Body::Text("{\"status\":\"ok\",\"service\":\"nyuchi-maps\"}".into()),
                    )?);
                }
                "/ready" => return self.ready().await,
                "/openapi.json" => {
                    return Ok(json_response(
                        OPENAPI_JSON.to_string(),
                        CACHE_ASSET,
                        self.header("If-None-Match").as_deref(),
                    )?);
                }
                "/coverage.json" => {
                    let build = crate::current::current_build(&self.env, &self.cfg).await;
                    let loaded = if self.cfg.regions_on() {
                        Some(regions::load_manifest(&self.env, &self.cfg).await)
                    } else {
                        None
                    };
                    return Ok(json_response(
                        coverage(build.as_deref(), loaded.as_ref().map(|l| &l.manifest)),
                        CACHE_COVERAGE,
                        self.header("If-None-Match").as_deref(),
                    )?);
                }
                "/embed" => return self.redirect("/embed/"),
                "/favicon.png" | "/favicon-dark.png" | "/robots.txt" | "/llms.txt" => {
                    return web::serve(&self.env, &self.req, path, Kind::File, MapQuery::default())
                        .await;
                }
                "/embed/" => {
                    return web::serve(&self.env, &self.req, path, Kind::Embed, self.map_query())
                        .await;
                }
                _ => {}
            }
            if policy::PAGES.contains(&path) {
                return web::serve(&self.env, &self.req, path, Kind::Page, self.map_query()).await;
            }
            for page in policy::PAGES.iter().skip(1) {
                if path == page.trim_end_matches('/') {
                    return self.redirect(page);
                }
            }
            if path == "/assets" || path.starts_with("/assets/") {
                return web::serve(&self.env, &self.req, path, Kind::Asset, MapQuery::default())
                    .await;
            }
        }

        if path == "/internal/v1/regions" || path.starts_with("/internal/v1/regions/") {
            return self.internal(path).await;
        }

        if path == "/v1" || path.starts_with("/v1/") {
            // The rate limiter: every /v1 route except tiles, which limit
            // themselves on an edge-cache miss.
            if !is_tile_path(path)
                && let Some(limited) = self.check_rate_limit().await?
            {
                return Ok(limited);
            }
            if get && let Some(res) = self.v1(path).await? {
                return Ok(res);
            }
        }
        Ok(js::json_error(404, "not_found", &[])?)
    }

    fn redirect(&self, to_path: &str) -> R<Response> {
        let mut u = self.url.clone();
        u.set_path(to_path);
        Ok(js::response(308, &[("Location", u.as_str())], Body::Empty)?)
    }

    async fn ready(&self) -> R<Response> {
        let bucket = self.env.bucket("MAPS_BUCKET")?;
        let live = crate::current::current_archive(&self.env, &self.cfg).await;
        match bucket.head(&live.key).await {
            Ok(Some(_)) => Ok(js::response(
                200,
                &[
                    ("Content-Type", "application/json"),
                    ("Cache-Control", NO_STORE),
                ],
                Body::Text("{\"status\":\"ready\",\"service\":\"nyuchi-maps\"}".into()),
            )?),
            Ok(None) | Err(_) => Ok(js::response(
                503,
                &[
                    ("Content-Type", "application/json"),
                    ("Cache-Control", NO_STORE),
                ],
                Body::Text("{\"status\":\"not_ready\",\"service\":\"nyuchi-maps\"}".into()),
            )?),
        }
    }

    // ---- /v1 --------------------------------------------------------------

    async fn v1(&self, path: &str) -> R<Option<Response>> {
        let segs: Vec<String> = path.split('/').skip(1).map(decode_component).collect();
        let s: Vec<&str> = segs.iter().map(String::as_str).collect();
        Ok(Some(match s.as_slice() {
            ["v1", "tiles.json"] => self.tile_json(DEFAULT_SOURCE_ID).await?,
            ["v1", "tiles", z, x, file] => self.tile(DEFAULT_SOURCE_ID, z, x, file).await?,
            ["v1", "sources", id, "tiles.json"] => {
                if is_source(id) {
                    self.tile_json(id).await?
                } else {
                    js::json_error(404, "source_not_found", &[])?
                }
            }
            ["v1", "sources", id, "tiles", z, x, file] => {
                if is_source(id) {
                    self.tile(id, z, x, file).await?
                } else {
                    js::json_error(404, "source_not_found", &[])?
                }
            }
            ["v1", "styles", file] => self.style(file)?,
            ["v1", "fonts", stack, file] => self.font(stack, file).await?,
            ["v1", "sprites", file] => self.sprite(file).await?,
            _ => return Ok(None),
        }))
    }

    fn base(&self) -> String {
        base_url(self.cfg.public_base_url.as_deref(), self.url.as_str())
    }

    fn if_none_match(&self) -> Option<String> {
        self.header("If-None-Match")
    }

    fn archive_source(&self, key: &str) -> R<R2Source> {
        Ok(R2Source {
            bucket: self.env.bucket("MAPS_BUCKET")?,
            key: key.to_string(),
        })
    }

    fn style(&self, file: &str) -> R<Response> {
        let name = parse_style_file(file);
        let lang = parse_lang(
            self.url
                .query_pairs()
                .find(|(k, _)| k == "lang")
                .map(|(_, v)| v.into_owned())
                .as_deref(),
        );
        let Some(lang) = lang else {
            return Ok(js::json_error(400, "invalid_lang", &[])?);
        };
        let Some(style) = name.and_then(|n| styles::style_json(n, &self.base(), &lang)) else {
            return Ok(js::json_error(404, "style_not_found", &[])?);
        };
        Ok(json_response(
            style,
            CACHE_ASSET,
            self.if_none_match().as_deref(),
        )?)
    }

    /// The archive a source reads and the version that keys its cached
    /// tiles: the pointer's for the base map when there is one, else the vars.
    async fn live_archive(&self, id: &str) -> CurrentArchive {
        if id == DEFAULT_SOURCE_ID {
            crate::current::current_archive(&self.env, &self.cfg).await
        } else {
            match sources::find(id).and_then(|s| s.archive) {
                Some((key, version)) => CurrentArchive {
                    key: key.to_string(),
                    version: version.to_string(),
                },
                None => self.cfg.archive_from_vars(),
            }
        }
    }

    async fn tile_json(&self, id: &str) -> R<Response> {
        let key = self.live_archive(id).await.key;
        let source = self.archive_source(&key)?;
        let archive = Archive::new(&source, caches());
        let header = archive.header().await?;
        let Some(ext) = header.tile_type.ext() else {
            return Ok(js::json_error(500, "unsupported_tile_type", &[])?);
        };
        let layers = if ext == "mvt" {
            self.vector_layers(&archive, &key, &header).await?
        } else {
            None
        };
        let base = self.base();
        let text = tilejson::tilejson(
            &header,
            &tilejson::Params {
                source_id: id,
                base: &base,
                ext,
                vector_layers: layers,
                regions_on: self.cfg.regions_on(),
                credit_ids: sources::find(id).and_then(|s| s.credit_ids),
            },
        );
        Ok(json_response(
            text,
            CACHE_ASSET,
            self.if_none_match().as_deref(),
        )?)
    }

    async fn vector_layers(
        &self,
        archive: &Archive<'_, R2Source>,
        key: &str,
        header: &Header,
    ) -> R<Option<Vec<Value>>> {
        let cache_key = format!("{key}|{}", header.etag.as_deref().unwrap_or(""));
        if let Some(v) = LAYERS.with(|m| m.borrow().get(&cache_key).cloned()) {
            return Ok(v);
        }
        let meta = archive.metadata(header).await?;
        let layers = meta.and_then(|m| m.get("vector_layers").and_then(Value::as_array).cloned());
        LAYERS.with(|m| {
            let mut m = m.borrow_mut();
            if m.len() > 16 {
                m.clear();
            }
            m.insert(cache_key, layers.clone());
        });
        Ok(layers)
    }

    fn edge(&self) -> Option<wasm_bindgen::JsValue> {
        if self.cfg.edge_cache.as_deref() == Some("off") {
            None
        } else {
            js::edge_cache().ok()
        }
    }

    /// The edge-cached tile for a key, as a response, or a 304.
    async fn edge_hit(
        &self,
        edge: Option<&wasm_bindgen::JsValue>,
        key: &str,
    ) -> R<Option<Response>> {
        let Some(edge) = edge else { return Ok(None) };
        let Some(hit) = js::cache_match(edge, key).await? else {
            return Ok(None);
        };
        if let Some(etag) = hit.headers().get("ETag").ok().flatten()
            && etag_matches(self.if_none_match().as_deref(), &etag)
        {
            let h = Headers::new_with_headers(&hit.headers())
                .map_err(|e| worker::Error::RustError(format!("{e:?}")))?;
            return Ok(Some(js::build_with(304, "", h, Body::Empty, false)?));
        }
        Ok(Some(js::rebuild(&hit)?))
    }

    fn defer(&self, fut: impl std::future::Future<Output = ()> + 'static) {
        self.ctx.wait_until(fut);
    }

    async fn serve_archive(
        &self,
        archive_key: &str,
        cache_key: &str,
        req: &TileRequest,
        edge: Option<&wasm_bindgen::JsValue>,
        label: Option<&str>,
    ) -> R<Response> {
        let source = self.archive_source(archive_key)?;
        let archive = Archive::new(&source, caches());
        let header = archive.header().await?;
        let ext = header.tile_type.ext();
        if ext != Some(req.ext.as_str()) {
            return Ok(js::json_error(
                404,
                "format_mismatch",
                &[("Cache-Control", CACHE_MISS)],
            )?);
        }
        if req.z < u32::from(header.min_zoom) || req.z > u32::from(header.max_zoom) {
            return Ok(js::json_error(
                404,
                "zoom_out_of_range",
                &[("Cache-Control", CACHE_MISS)],
            )?);
        }
        let encoding = tile_encoding(&header).map_err(Fault::UnsupportedCompression)?;
        let mut headers: Vec<(&str, String)> = vec![
            ("Content-Type", content_type(&req.ext).to_string()),
            ("Cache-Control", CACHE_TILE.to_string()),
        ];
        if let Some(l) = label {
            headers.push(("X-Tile-Source", l.to_string()));
        }
        if let Some(e) = encoding {
            headers.push(("Content-Encoding", e.to_string()));
        }
        let etag = header
            .etag
            .as_ref()
            .map(|e| format!("\"{e}:{}/{}/{}\"", req.z, req.x, req.y));
        if let Some(e) = &etag {
            headers.push(("ETag", e.clone()));
        }
        let as_refs = |h: &[(&str, String)]| -> Vec<(String, String)> {
            h.iter()
                .map(|(k, v)| ((*k).to_string(), v.clone()))
                .collect()
        };
        let owned = as_refs(&headers);
        let to_headers = |owned: &[(String, String)]| -> R<Headers> {
            let h = Headers::new().map_err(|e| worker::Error::RustError(format!("{e:?}")))?;
            for (k, v) in owned {
                let _ = h.set(k, v);
            }
            Ok(h)
        };
        // The ETag is derived from the cached header, so a matching validator is
        // answered before the directory or the tile is read from R2.
        if let Some(e) = &etag
            && etag_matches(self.if_none_match().as_deref(), e)
        {
            return Ok(js::build_with(
                304,
                "",
                to_headers(&owned)?,
                Body::Empty,
                false,
            )?);
        }
        let Some(found) = archive.get_zxy(req.z, req.x, req.y).await? else {
            // Inside the archive's zoom range but no data here (ocean, empty cell).
            let mut empty = vec![("Cache-Control", CACHE_EMPTY)];
            if let Some(l) = label {
                empty.push(("X-Tile-Source", l));
            }
            return Ok(js::response(204, &empty, Body::Empty)?);
        };
        let res = js::build(
            200,
            "",
            to_headers(&owned)?,
            Body::Bytes(found.data.clone()),
        )?;
        if let Some(edge) = edge {
            // A second response from the same bytes (not a clone, which would
            // lose encodeBody "manual"), written after the answer is sent.
            let copy = js::build(200, "", to_headers(&owned)?, Body::Bytes(found.data))?;
            let (edge, key) = (edge.clone(), cache_key.to_string());
            self.defer(async move {
                if let Err(e) = js::cache_put(&edge, &key, &copy).await {
                    log_error("maps.cache_put", json!({"error": e.to_string()}));
                }
            });
        }
        Ok(res)
    }

    async fn not_stored(
        &self,
        req: &TileRequest,
        cell: grid::Cell,
        state: &maps_core::manifest::Loaded,
        edge: Option<&wasm_bindgen::JsValue>,
        fallback_key: &str,
    ) -> R<Response> {
        let hit = if self.cfg.fallback_mode.as_deref() == Some("upstream") {
            self.edge_hit(edge, fallback_key).await?
        } else {
            None
        };
        // The limit comes before the ledger: a refused request must not reach it.
        if hit.is_none()
            && let Some(limited) = self.check_rate_limit().await?
        {
            return Ok(limited);
        }
        if regions::may_create_demand(&self.env, &self.cfg, &self.req).await {
            let (env, cfg) = (self.env.clone(), self.cfg.clone());
            let ip = self.header("CF-Connecting-IP");
            let (cell_s, tile) = (
                grid::cell_id(cell),
                format!("{}/{}/{}", req.z, req.x, req.y),
            );
            self.defer(regions::report_demand(env, cfg, cell_s, tile, ip));
        }
        if let Some(hit) = hit {
            return Ok(hit);
        }
        let upstream_url = state.manifest.upstream.as_ref().map(|(u, _)| u.as_str());
        if let Some(data) =
            regions::upstream_tile(&self.env, &self.cfg, upstream_url, req.z, req.x, req.y).await
        {
            let headers = [
                ("Content-Type", "application/vnd.mapbox-vector-tile"),
                ("Content-Encoding", "gzip"),
                ("Cache-Control", CACHE_UPSTREAM),
                ("X-Tile-Source", "upstream"),
            ];
            if let Some(edge) = edge {
                let copy = js::response(200, &headers, Body::Bytes(data.clone()))?;
                let (edge, key) = (edge.clone(), fallback_key.to_string());
                self.defer(async move {
                    let _ = js::cache_put(&edge, &key, &copy).await;
                });
            }
            return Ok(js::response(200, &headers, Body::Bytes(data))?);
        }
        Ok(js::response(
            204,
            &[("Cache-Control", CACHE_FALLBACK), ("X-Tile-Source", "none")],
            Body::Empty,
        )?)
    }

    async fn tile(&self, id: &str, z: &str, x: &str, file: &str) -> R<Response> {
        let Some(req) = parse_tile(z, x, file) else {
            return Ok(js::json_error(400, "invalid_tile_coordinates", &[])?);
        };
        let edge = self.edge();
        // The live archive and its version: the pointer object's when there is
        // one (src/current.rs), else TILES_KEY and TILES_VERSION.
        let CurrentArchive { key, version } = self.live_archive(id).await;
        // Key on origin + path + the archive version only: a query string must
        // not bypass the cache, and switching the archive (a new pointer
        // version, or a bumped TILES_VERSION) retires every cached tile of the
        // old one.
        let origin = self.url.origin().ascii_serialization();
        let key_for = |suffix: &str| {
            format!(
                "{origin}{}?v={}{suffix}",
                self.url.path(),
                encode_uri_component(&version)
            )
        };
        let primary_key = key_for("");
        if let Some(hit) = self.edge_hit(edge.as_ref(), &primary_key).await? {
            return Ok(hit);
        }
        if id != DEFAULT_SOURCE_ID || !self.cfg.regions_on() {
            // Only a miss costs the origin anything, so only a miss is limited.
            if let Some(limited) = self.check_rate_limit().await? {
                return Ok(limited);
            }
            return self
                .serve_archive(&key, &primary_key, &req, edge.as_ref(), None)
                .await;
        }

        // On-demand regions: where does this tile live?
        let source = self.archive_source(&key)?;
        let header = Archive::new(&source, caches()).header().await?;
        if header.tile_type.ext() != Some(req.ext.as_str()) {
            return Ok(js::json_error(
                404,
                "format_mismatch",
                &[("Cache-Control", CACHE_MISS)],
            )?);
        }
        let state = regions::load_manifest(&self.env, &self.cfg).await;
        match classify(&state, &header, req.z, req.x, req.y) {
            Classification::Region(region) => {
                let region_key = key_for(&format!("&r={}", encode_uri_component(&region.key)));
                if let Some(cached) = self.edge_hit(edge.as_ref(), &region_key).await? {
                    return Ok(cached);
                }
                if let Some(limited) = self.check_rate_limit().await? {
                    return Ok(limited);
                }
                self.serve_archive(
                    &region.key,
                    &region_key,
                    &req,
                    edge.as_ref(),
                    Some("region"),
                )
                .await
            }
            Classification::Missing(cell) => {
                let fb = key_for(&format!("&fb={}", state.manifest.version));
                self.not_stored(&req, cell, &state, edge.as_ref(), &fb)
                    .await
            }
            Classification::Primary => {
                if let Some(limited) = self.check_rate_limit().await? {
                    return Ok(limited);
                }
                self.serve_archive(&key, &primary_key, &req, edge.as_ref(), Some("primary"))
                    .await
            }
        }
    }

    /// Stream an R2 object. R2 evaluates the request's conditionals itself, so
    /// a matching `If-None-Match` never transfers the body.
    async fn serve_object(&self, key: &str, content_type: &str) -> R<Response> {
        let raw_bucket: wasm_bindgen::JsValue =
            js_sys::Reflect::get(self.env.as_ref(), &"MAPS_BUCKET".into())
                .map_err(|e| worker::Error::RustError(format!("{e:?}")))?;
        let request_headers = self.req.inner().headers();
        let Some(object) = js::r2_get_conditional(&raw_bucket, key, &request_headers).await? else {
            return Ok(js::json_error(
                404,
                "not_found",
                &[("Cache-Control", CACHE_MISS)],
            )?);
        };
        let etag = js::prop_str(&object, "httpEtag").unwrap_or_default();
        let headers = [
            ("Content-Type", content_type),
            ("Cache-Control", CACHE_ASSET),
            ("ETag", etag.as_str()),
        ];
        match js::prop(&object, "body") {
            Some(body) => {
                use wasm_bindgen::JsCast;
                let stream: web_sys::ReadableStream = body
                    .dyn_into()
                    .map_err(|_| worker::Error::RustError("body is not a stream".into()))?;
                let h = Headers::new().map_err(|e| worker::Error::RustError(format!("{e:?}")))?;
                for (k, v) in headers {
                    let _ = h.set(k, v);
                }
                Ok(js::build_with(200, "", h, Body::Stream(stream), false)?)
            }
            None => Ok(js::response(304, &headers, Body::Empty)?),
        }
    }

    async fn font(&self, stack: &str, file: &str) -> R<Response> {
        let (names, range) = (parse_font_stack(stack), parse_font_range(file));
        let (Some(names), Some(range)) = (names, range) else {
            return Ok(js::json_error(400, "invalid_font_request", &[])?);
        };
        // A stack lists fallbacks: the first font we hold wins.
        for name in names {
            let res = self
                .serve_object(
                    &format!("fonts/{name}/{range}.pbf"),
                    "application/x-protobuf",
                )
                .await?;
            if res.status() != 404 {
                return Ok(res);
            }
        }
        Ok(js::json_error(
            404,
            "not_found",
            &[("Cache-Control", CACHE_MISS)],
        )?)
    }

    async fn sprite(&self, file: &str) -> R<Response> {
        let Some(sprite) = parse_sprite_file(file) else {
            return Ok(js::json_error(400, "invalid_sprite_request", &[])?);
        };
        let key = format!(
            "sprites/{}{}.{}",
            sprite.name,
            if sprite.retina { "@2x" } else { "" },
            sprite.ext
        );
        self.serve_object(
            &key,
            if sprite.ext == "json" {
                "application/json"
            } else {
                "image/png"
            },
        )
        .await
    }

    // ---- the region builder's calls ------------------------------------------

    async fn internal(&self, path: &str) -> R<Response> {
        if self.cfg.ledger_is_legacy() {
            // The TypeScript Worker owns the ledger, the builder's token and the
            // manifest writes: pass the builder's call to it unchanged.
            let upstream: Response = self
                .env
                .service("LEGACY")?
                .fetch_request(self.req.clone()?)
                .await?
                .into();
            // Its CORS headers are added once, by this Worker, on the way out.
            let res = js::rebuild(&upstream)?;
            for h in [
                "Vary",
                "Access-Control-Allow-Origin",
                "Access-Control-Expose-Headers",
            ] {
                let _ = res.headers().delete(h);
            }
            return Ok(res);
        }
        let Some(token) = self.cfg.builder_token.as_deref().filter(|t| !t.is_empty()) else {
            return Ok(js::json_error(404, "not_found", &[])?);
        };
        if !self.cfg.has_demand {
            return Ok(js::json_error(404, "not_found", &[])?);
        }
        if let Some(limited) = self.check_rate_limit().await? {
            return Ok(limited);
        }
        let given = self.header("Authorization").and_then(|h| {
            h.strip_prefix("Bearer ")
                .filter(|t| !t.is_empty())
                .map(str::to_string)
        });
        let authorised = given.is_some_and(|g| token_matches(&g, token));
        if !authorised {
            return Ok(js::json_error(401, "unauthorized", &[])?);
        }
        let sub = path.strip_prefix("/internal/v1/regions").unwrap_or("");
        let post = self.method == "POST";
        let mut req = self.req.clone()?;
        let body: Option<serde_json::Map<String, Value>> = if post {
            req.json::<Value>().await.ok().and_then(|v| match v {
                Value::Object(o) => Some(o),
                _ => None,
            })
        } else {
            None
        };
        let is_str = |v: Option<&Value>, max: usize| {
            v.and_then(Value::as_str)
                .filter(|s| !s.is_empty() && s.len() <= max)
                .map(str::to_string)
        };
        match (self.method.as_str(), sub) {
            ("POST", "/claim") => {
                let Some(b) = body else {
                    return Ok(js::json_error(400, "invalid_body", &[])?);
                };
                let seconds = b
                    .get("lease_seconds")
                    .and_then(Value::as_f64)
                    .unwrap_or(3600.0);
                let mut res = regions::ledger_call(
                    &self.env,
                    &self.cfg,
                    "/claim",
                    &json!({"lease_seconds": seconds}),
                )
                .await?;
                if res.status_code() == 204 {
                    return Ok(js::response(204, &[], Body::Empty)?);
                }
                let text = res.text().await?;
                Ok(js::response(
                    200,
                    &[
                        ("Content-Type", "application/json"),
                        ("Cache-Control", NO_STORE),
                    ],
                    Body::Text(text),
                )?)
            }
            ("POST", "/complete") => {
                let Some(b) = body else {
                    return Ok(js::json_error(400, "invalid_body", &[])?);
                };
                let (lease, cell, key) = (
                    is_str(b.get("lease"), 64),
                    is_str(b.get("cell"), 16),
                    is_str(b.get("key"), 120),
                );
                let (Some(lease), Some(cell), Some(key)) = (lease, cell, key) else {
                    return Ok(js::json_error(400, "invalid_body", &[])?);
                };
                if grid::parse_cell(&cell).is_none() {
                    return Ok(js::json_error(400, "invalid_cell", &[])?);
                }
                let build = is_str(b.get("build"), 16).unwrap_or_default();
                let upstream = is_str(b.get("upstream_url"), 300);
                let mut res = regions::ledger_call(
                    &self.env,
                    &self.cfg,
                    "/complete",
                    &json!({"lease": lease, "cell": cell, "key": key, "build": build, "upstream_url": upstream}),
                )
                .await?;
                let v: Value = res.json().await?;
                if v["ok"] == Value::Bool(true) {
                    return Ok(js::response(
                        200,
                        &[
                            ("Content-Type", "application/json"),
                            ("Cache-Control", NO_STORE),
                        ],
                        Body::Text(maps_core::json::to_string(&v)),
                    )?);
                }
                let error = v["error"].as_str().unwrap_or("unknown");
                let status = if error == "manifest_conflict" {
                    409
                } else {
                    422
                };
                Ok(js::json_error(status, error, &[])?)
            }
            ("POST", "/fail") => {
                let Some(b) = body else {
                    return Ok(js::json_error(400, "invalid_body", &[])?);
                };
                let (lease, cell) = (is_str(b.get("lease"), 64), is_str(b.get("cell"), 16));
                let (Some(lease), Some(cell)) = (lease, cell) else {
                    return Ok(js::json_error(400, "invalid_body", &[])?);
                };
                let error = is_str(b.get("error"), 300).unwrap_or_else(|| "unspecified".into());
                let permanent = b.get("permanent") == Some(&Value::Bool(true));
                let mut res = regions::ledger_call(
                    &self.env,
                    &self.cfg,
                    "/fail",
                    &json!({"lease": lease, "cell": cell, "error": error, "permanent": permanent}),
                )
                .await?;
                let v: Value = res.json().await?;
                if v["ok"] == Value::Bool(true) {
                    return Ok(js::response(
                        200,
                        &[("Content-Type", "application/json")],
                        Body::Text(maps_core::json::to_string(&v)),
                    )?);
                }
                Ok(js::json_error(409, "lease_mismatch", &[])?)
            }
            ("POST", "/rearm") => {
                let cell = body
                    .as_ref()
                    .and_then(|b| is_str(b.get("cell"), 16))
                    .filter(|c| grid::parse_cell(c).is_some());
                let Some(cell) = cell else {
                    return Ok(js::json_error(400, "invalid_body", &[])?);
                };
                let mut res =
                    regions::ledger_call(&self.env, &self.cfg, "/rearm", &json!({"cell": cell}))
                        .await?;
                let v: Value = res.json().await?;
                if v["ok"] == Value::Bool(true) {
                    return Ok(js::response(
                        200,
                        &[("Content-Type", "application/json")],
                        Body::Text("{\"ok\":true}".into()),
                    )?);
                }
                Ok(js::json_error(409, "not_dead", &[])?)
            }
            ("GET" | "HEAD", "/state") => {
                let mut res =
                    regions::ledger_call(&self.env, &self.cfg, "/state", &Value::Null).await?;
                let text = res.text().await?;
                Ok(js::response(
                    200,
                    &[
                        ("Content-Type", "application/json"),
                        ("Cache-Control", NO_STORE),
                    ],
                    Body::Text(text),
                )?)
            }
            _ => Ok(js::json_error(404, "not_found", &[])?),
        }
    }
}

/// Constant-time comparison of two secrets, through their hashes.
fn token_matches(given: &str, expected: &str) -> bool {
    use sha2::{Digest, Sha256};
    let a = Sha256::digest(given.as_bytes());
    let b = Sha256::digest(expected.as_bytes());
    a.iter().zip(b.iter()).fold(0u8, |d, (x, y)| d | (x ^ y)) == 0
}

fn is_source(id: &str) -> bool {
    is_name(id) && sources::find(id).is_some()
}

/// `/^\/v1\/(sources\/[^/]+\/)?tiles\/[^/]+\/[^/]+\/[^/]+$/`
fn is_tile_path(path: &str) -> bool {
    let rest = match path.strip_prefix("/v1/") {
        Some(r) => r,
        None => return false,
    };
    let rest = match rest.strip_prefix("sources/") {
        Some(r) => match r.split_once('/') {
            Some((id, tail)) if !id.is_empty() => tail,
            _ => return false,
        },
        None => rest,
    };
    let Some(rest) = rest.strip_prefix("tiles/") else {
        return false;
    };
    let parts: Vec<&str> = rest.split('/').collect();
    parts.len() == 3 && parts.iter().all(|p| !p.is_empty())
}

/// `encodeURIComponent`.
fn encode_uri_component(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        if b.is_ascii_alphanumeric()
            || matches!(
                b,
                b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')'
            )
        {
            out.push(char::from(b));
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

#[allow(dead_code)]
fn _unused(_: &pmtiles::Error, _: &str) -> String {
    error_body("x")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn path_segments_decode_like_hono() {
        assert_eq!(
            decode_component("Noto%20Sans%20Regular"),
            "Noto Sans Regular"
        );
        assert_eq!(decode_component("a%2Cb"), "a,b");
        assert_eq!(decode_component("2%2Emvt"), "2.mvt");
        assert_eq!(decode_component("%32"), "2");
        assert_eq!(decode_component("%C3%A9"), "\u{e9}");
        // An undecodable run is left as received; so is a lone percent sign.
        assert_eq!(decode_component("%FF%FE"), "%FF%FE");
        assert_eq!(decode_component("100%"), "100%");
        assert_eq!(decode_component("%zz"), "%zz");
        assert_eq!(decode_component("a%2Fb"), "a/b");
        assert_eq!(decode_component("plain"), "plain");
    }

    #[test]
    fn tile_paths_are_the_ones_that_limit_themselves() {
        assert!(is_tile_path("/v1/tiles/3/4/5.mvt"));
        assert!(is_tile_path("/v1/sources/basemap/tiles/3/4/5.mvt"));
        assert!(!is_tile_path("/v1/tiles.json"));
        assert!(!is_tile_path("/v1/tiles/3/4"));
        assert!(!is_tile_path("/v1/tiles/3/4/5/6"));
        assert!(!is_tile_path("/v1/tiles/3//5"));
        assert!(!is_tile_path("/v1/sources//tiles/3/4/5.mvt"));
        assert!(!is_tile_path("/v1/styles/light.json"));
        assert!(!is_tile_path("/health"));
    }

    #[test]
    fn cache_keys_encode_like_encode_uri_component() {
        assert_eq!(encode_uri_component("2"), "2");
        assert_eq!(
            encode_uri_component("tiles/regions/6-1-1-b.pmtiles"),
            "tiles%2Fregions%2F6-1-1-b.pmtiles"
        );
        assert_eq!(encode_uri_component("a b&c=d"), "a%20b%26c%3Dd");
        assert_eq!(encode_uri_component("~!*'()"), "~!*'()");
        assert_eq!(encode_uri_component("\u{e9}"), "%C3%A9");
    }

    #[test]
    fn the_builder_token_compares_whole() {
        assert!(token_matches("secret-token", "secret-token"));
        assert!(!token_matches("secret-token", "secret-tokeN"));
        assert!(!token_matches("", "secret-token"));
        assert!(!token_matches("secret", "secret-token"));
    }

    #[test]
    fn sources_are_looked_up_by_name() {
        assert!(is_source("basemap"));
        assert!(is_source("satellite"));
        assert!(!is_source("places"));
        assert!(!is_source("Basemap"));
        assert!(!is_source("../x"));
    }
}
