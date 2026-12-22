//! On-demand regions in the Worker: the in-memory manifest, demand reports to
//! the ledger and the optional single-tile upstream read
//! (`src/regions/{manifest,demand,fallback}.ts`).

use std::cell::RefCell;
use std::collections::HashMap;

use maps_core::allowlist;
use maps_core::cors::{is_origin_allowed, parse_allowed_origins};
use maps_core::manifest::{Loaded, Manifest, parse_manifest};
use maps_core::pmtiles::{Archive, Caches, Compression, TileType};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use wasm_bindgen::{JsCast, JsValue};
use worker::{Env, Method, Request, RequestInit};

use crate::config::Config;
use crate::fault::R;
use crate::{log_event, r2};

const MANIFEST_MAX_BYTES: u64 = 1_000_000;

struct Held {
    at: f64,
    loaded: Loaded,
}

thread_local! {
    static MANIFEST: RefCell<Option<Held>> = const { RefCell::new(None) };
    static RECENT: RefCell<HashMap<String, f64>> = RefCell::new(HashMap::new());
    static UPSTREAM_CACHES: &'static Caches = Box::leak(Box::new(Caches::default()));
}

/// Milliseconds since the epoch.
#[must_use]
pub fn now_ms() -> f64 {
    js_sys::Date::now()
}

/// The manifest, held in memory for `MANIFEST_TTL_SECONDS` (60). A failed or
/// invalid read keeps the last good copy; with none, the manifest is empty. An
/// absent object is valid: no regions yet.
pub async fn load_manifest(env: &Env, cfg: &Config) -> Loaded {
    let now = now_ms();
    let ttl = cfg.manifest_ttl_ms();
    if let Some(l) = MANIFEST.with(|m| {
        m.borrow()
            .as_ref()
            .filter(|h| now - h.at < ttl)
            .map(|h| h.loaded.clone())
    }) {
        return l;
    }
    let result = read_manifest(env, cfg).await;
    let keep = |loaded: Loaded| {
        MANIFEST.with(|m| {
            *m.borrow_mut() = Some(Held {
                at: now,
                loaded: loaded.clone(),
            })
        });
        loaded
    };
    match result {
        Ok(Some(manifest)) => {
            let prior = MANIFEST.with(|m| m.borrow().as_ref().map(|h| h.loaded.manifest.version));
            if prior != Some(manifest.version) {
                log_event(
                    "maps.manifest",
                    json!({"result": "loaded", "version": manifest.version}),
                );
            }
            keep(Loaded::new(manifest))
        }
        Ok(None) => {
            log_event("maps.manifest", json!({"result": "missing"}));
            keep(Loaded::new(Manifest::empty()))
        }
        Err(e) => {
            log_event("maps.manifest", json!({"result": "stale", "error": e}));
            let prior = MANIFEST.with(|m| m.borrow().as_ref().map(|h| h.loaded.clone()));
            keep(prior.unwrap_or_else(|| Loaded::new(Manifest::empty())))
        }
    }
}

async fn read_manifest(env: &Env, cfg: &Config) -> Result<Option<Manifest>, String> {
    let bucket = env.bucket("MAPS_BUCKET").map_err(|e| e.to_string())?;
    let object = bucket
        .get(cfg.manifest_key())
        .execute()
        .await
        .map_err(|e| e.to_string())?;
    let Some(object) = object else {
        return Ok(None);
    };
    let body = object.body().ok_or("manifest has no body")?;
    let bytes = body.bytes().await.map_err(|e| e.to_string())?;
    let parsed = (bytes.len() as u64 <= MANIFEST_MAX_BYTES)
        .then(|| {
            String::from_utf8(bytes)
                .ok()
                .and_then(|t| parse_manifest(&t))
        })
        .flatten();
    parsed.map(Some).ok_or_else(|| {
        log_event("maps.manifest", json!({"result": "invalid"}));
        "invalid manifest".to_string()
    })
}

thread_local! {
    /// The KV allow-list and when this isolate stops trusting it (ms).
    static ALLOWLIST: RefCell<Option<(Vec<String>, f64)>> = const { RefCell::new(None) };
}

/// The origins that may record region demand: the `ALLOWLIST` KV list, held
/// for `allowlist::TTL_MS`, or `ALLOWED_ORIGINS` when KV has nothing usable
/// (not cached). Never fails.
async fn allowed_origins(env: &Env, cfg: &Config) -> Vec<String> {
    let now = js_sys::Date::now();
    if let Some(list) = ALLOWLIST.with(|c| {
        c.borrow()
            .as_ref()
            .filter(|(_, until)| *until > now)
            .map(|(l, _)| l.clone())
    }) {
        return list;
    }
    if let Ok(kv) = env.kv("ALLOWLIST")
        && let Ok(text) = kv.get(allowlist::KEY).cache_ttl(300).text().await
        && let Some(list) = allowlist::parse(text.as_deref())
    {
        ALLOWLIST.with(|c| *c.borrow_mut() = Some((list.clone(), now + allowlist::TTL_MS)));
        return list;
    }
    parse_allowed_origins(cfg.allowed_origins.as_deref())
}

/// Demand needs a browser of ours: an `Origin` on the allow-list (KV, falling
/// back to `ALLOWED_ORIGINS`), or a same-origin fetch (`Sec-Fetch-Site`). One
/// layer next to the caps in the ledger.
pub async fn may_create_demand(env: &Env, cfg: &Config, req: &Request) -> bool {
    if cfg.demand_require_origin.as_deref() == Some("0") {
        return true;
    }
    let headers = req.headers();
    if headers.get("Sec-Fetch-Site").ok().flatten().as_deref() == Some("same-origin") {
        return true;
    }
    match headers.get("Origin") {
        Ok(Some(origin)) => is_origin_allowed(&origin, &allowed_origins(env, cfg).await),
        _ => false,
    }
}

fn client_id(ip: Option<&str>, day: &str) -> String {
    let client = ip.map_or_else(|| "none".to_string(), maps_core::http::client_key);
    let digest = Sha256::digest(format!("{client}|{day}").as_bytes());
    maps_core::http::hex(&digest[..8])
}

/// The TypeScript ledger's RPC stub (`LEDGER_BACKEND=legacy`).
fn legacy_stub(env: &Env, cfg: &Config) -> R<JsValue> {
    let ns = env.durable_object("DEMAND")?;
    let stub = ns.id_from_name(cfg.ledger_name())?.get_stub()?;
    Ok(stub.into_rpc::<js_sys::Object>().into())
}

async fn rpc(stub: &JsValue, method: &str, args: &[JsValue]) -> R<JsValue> {
    let f: js_sys::Function = js_sys::Reflect::get(stub, &method.into())
        .map_err(|e| crate::fault::Fault::Other(format!("{method}: {e:?}")))?
        .dyn_into()
        .map_err(|_| crate::fault::Fault::Other(format!("{method} is not callable")))?;
    let arr = js_sys::Array::new();
    for a in args {
        arr.push(a);
    }
    // Reflect.apply, not f.apply(): an RPC property is a proxy whose own
    // `apply` would be taken for a remote method.
    let promise = js_sys::Reflect::apply(&f, stub, &arr)
        .map_err(|e| crate::fault::Fault::Other(format!("{method}: {e:?}")))?;
    Ok(crate::js::await_js(promise).await?)
}

/// Record demand: the outcome's name.
pub async fn ledger_record(
    env: &Env,
    cfg: &Config,
    cell: &str,
    tile: &str,
    client: &str,
) -> R<String> {
    if cfg.ledger_is_legacy() {
        let c = cfg.caps();
        let input = crate::js::object(&[
            ("cell", cell.into()),
            ("tile", tile.into()),
            ("client", client.into()),
        ]);
        let caps = crate::js::object(&[
            ("minTiles", (c.min_tiles as f64).into()),
            ("ipCellsPerDay", (c.ip_cells_per_day as f64).into()),
            ("ipHitsPerDay", (c.ip_hits_per_day as f64).into()),
            ("newCellsPerDay", (c.new_cells_per_day as f64).into()),
            ("maxPending", (c.max_pending as f64).into()),
            ("upstreamPerDay", (c.upstream_per_day as f64).into()),
        ]);
        let out = rpc(
            &legacy_stub(env, cfg)?,
            "record",
            &[input.into(), caps.into()],
        )
        .await?;
        return Ok(out.as_string().unwrap_or_default());
    }
    let body = json!({"cell": cell, "tile": tile, "client": client, "caps": cfg.caps_json()});
    let mut res = ledger_call(env, cfg, "/record", &body).await?;
    let v: Value = res
        .json()
        .await
        .map_err(|e| crate::fault::Fault::Other(e.to_string()))?;
    Ok(v["outcome"].as_str().unwrap_or("error").to_string())
}

/// Spend one of the day's upstream-tile reads; false when the budget is gone.
pub async fn ledger_take_upstream(env: &Env, cfg: &Config) -> R<bool> {
    let cap = cfg.caps().upstream_per_day;
    if cfg.ledger_is_legacy() {
        let out = rpc(
            &legacy_stub(env, cfg)?,
            "takeUpstream",
            &[(cap as f64).into()],
        )
        .await?;
        return Ok(out.as_bool().unwrap_or(false));
    }
    let mut res = ledger_call(env, cfg, "/take_upstream", &json!({"cap": cap})).await?;
    let v: Value = res
        .json()
        .await
        .map_err(|e| crate::fault::Fault::Other(e.to_string()))?;
    Ok(v["ok"] == Value::Bool(true))
}

/// Call the ledger Durable Object.
pub async fn ledger_call(env: &Env, cfg: &Config, path: &str, body: &Value) -> R<worker::Response> {
    let ns = env.durable_object("DEMAND")?;
    let stub = ns.id_from_name(cfg.ledger_name())?.get_stub()?;
    let mut init = RequestInit::new();
    init.with_method(Method::Post)
        .with_body(Some(body.to_string().into()));
    let req = Request::new_with_init(&format!("https://ledger{path}"), &init)?;
    Ok(stub.fetch_with_request(req).await?)
}

/// Record demand for one cell. Never fails: a ledger fault must not hurt a tile.
pub async fn report_demand(env: Env, cfg: Config, cell: String, tile: String, ip: Option<String>) {
    let now = now_ms();
    let memo = format!("{cell}|{tile}");
    let skip = RECENT.with(|r| {
        let mut r = r.borrow_mut();
        if r.get(&memo).is_some_and(|until| *until > now) {
            return true;
        }
        if r.len() >= 2000 {
            r.clear();
        }
        r.insert(memo.clone(), now + 5.0 * 60_000.0);
        false
    });
    if skip {
        return;
    }
    let day = maps_core::ledger::day_of(now as i64);
    let outcome = ledger_record(&env, &cfg, &cell, &tile, &client_id(ip.as_deref(), &day)).await;
    match outcome {
        Ok(o) => log_event("maps.demand", json!({"outcome": o, "cell": cell})),
        Err(e) => {
            RECENT.with(|r| r.borrow_mut().remove(&memo));
            log_event(
                "maps.demand",
                json!({"outcome": "error", "cell": cell, "error": format!("{e:?}")}),
            );
        }
    }
}

/// One tile from the planet build by HTTP range reads, only when
/// `FALLBACK_MODE=upstream`, the manifest's URL is https on
/// `UPSTREAM_ALLOWED_HOST`, the ledger's daily budget has room, and the read
/// finishes inside `FALLBACK_TIMEOUT_MS`. Any other outcome is `None`.
pub async fn upstream_tile(
    env: &Env,
    cfg: &Config,
    upstream_url: Option<&str>,
    z: u32,
    x: u64,
    y: u64,
) -> Option<Vec<u8>> {
    if cfg.fallback_mode.as_deref() != Some("upstream") {
        return None;
    }
    let url = worker::Url::parse(upstream_url?).ok()?;
    if url.scheme() != "https" {
        return None;
    }
    let host = match url.port() {
        Some(p) => format!("{}:{p}", url.host_str()?),
        None => url.host_str()?.to_string(),
    };
    if cfg.upstream_allowed_host.as_deref() != Some(host.as_str()) {
        return None;
    }
    let result: Result<Option<Vec<u8>>, String> = async {
        if !ledger_take_upstream(env, cfg)
            .await
            .map_err(|e| format!("{e:?}"))?
        {
            log_event(
                "maps.fallback",
                json!({"mode": "upstream", "result": "budget"}),
            );
            return Ok(None);
        }
        let source = r2::HttpSource {
            url: url.to_string(),
            timeout_ms: cfg.fallback_timeout_ms(),
        };
        let caches: &'static Caches = UPSTREAM_CACHES.with(|c| *c);
        let archive = Archive::new(&source, caches);
        let header = archive.header().await.map_err(|e| e.to_string())?;
        if header.tile_type != TileType::Mvt || header.tile_compression != Compression::Gzip {
            return Ok(None);
        }
        let found = archive.get_zxy(z, x, y).await.map_err(|e| e.to_string())?;
        log_event(
            "maps.fallback",
            json!({"mode": "upstream", "result": if found.is_some() { "served" } else { "empty" }}),
        );
        Ok(found.map(|f| f.data))
    }
    .await;
    match result {
        Ok(v) => v,
        Err(e) => {
            log_event(
                "maps.fallback",
                json!({"mode": "upstream", "result": "error", "error": e}),
            );
            None
        }
    }
}
