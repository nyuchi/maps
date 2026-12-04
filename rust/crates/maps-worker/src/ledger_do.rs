//! The demand ledger as a `SQLite`-backed Durable Object.
//!
//! The logic is `maps_core::ledger`; this file binds it to the object's SQL
//! storage and speaks JSON over `fetch` (workers-rs has no RPC). It is also
//! the only writer of the regions manifest in R2, under conditional puts.

use maps_core::ledger::{
    Caps, CompleteInput, CompleteResult, Db, Ledger, Row, Val, next_manifest, verify_region_header,
};
use maps_core::manifest::{Manifest, RegionEntry, parse_manifest};
use maps_core::pmtiles::{Archive, Caches};
use serde_json::{Value, json};
use worker::{
    Conditional, DurableObject, Env, Request, Response, Result, SqlStorage, SqlStorageValue, State,
    durable_object,
};

use crate::config::Config;
use crate::r2::R2Source;

struct Sql(SqlStorage);

impl Db for Sql {
    fn exec(&self, sql: &str, params: &[Val]) -> std::result::Result<Vec<Row>, String> {
        let bindings: Vec<SqlStorageValue> = params
            .iter()
            .map(|p| match p {
                Val::Null => SqlStorageValue::Null,
                Val::Int(n) => SqlStorageValue::Integer(*n),
                Val::Text(s) => SqlStorageValue::String(s.clone()),
            })
            .collect();
        let cursor = self
            .0
            .exec(sql, Some(bindings))
            .map_err(|e| e.to_string())?;
        let rows: Vec<Value> = cursor.to_array().map_err(|e| e.to_string())?;
        Ok(rows
            .into_iter()
            .map(|r| {
                r.as_object()
                    .map(|o| {
                        o.iter()
                            .map(|(k, v)| {
                                let val =
                                    match v {
                                        Value::Null => Val::Null,
                                        Value::Number(n) =>
                                        {
                                            #[allow(clippy::cast_possible_truncation)]
                                            Val::Int(n.as_i64().unwrap_or_else(|| {
                                                n.as_f64().unwrap_or(0.0) as i64
                                            }))
                                        }
                                        Value::String(s) => Val::Text(s.clone()),
                                        other => Val::Text(other.to_string()),
                                    };
                                (k.clone(), val)
                            })
                            .collect()
                    })
                    .unwrap_or_default()
            })
            .collect())
    }
}

/// The demand ledger.
#[durable_object]
pub struct DemandLedger {
    state: State,
    env: Env,
}

fn json_response(v: &Value) -> Result<Response> {
    let mut r = Response::from_json(v)?;
    r.headers_mut().set("Cache-Control", "no-store")?;
    Ok(r)
}

fn caps_from(v: &Value) -> Caps {
    let d = Caps::default();
    let n = |k: &str, dflt: i64| v.get(k).and_then(Value::as_i64).unwrap_or(dflt);
    Caps {
        min_tiles: n("min_tiles", d.min_tiles),
        ip_cells_per_day: n("ip_cells_per_day", d.ip_cells_per_day),
        ip_hits_per_day: n("ip_hits_per_day", d.ip_hits_per_day),
        new_cells_per_day: n("new_cells_per_day", d.new_cells_per_day),
        max_pending: n("max_pending", d.max_pending),
        upstream_per_day: n("upstream_per_day", d.upstream_per_day),
    }
}

#[allow(clippy::cast_possible_truncation)]
fn now() -> i64 {
    js_sys::Date::now() as i64
}

impl DemandLedger {
    fn ledger(db: &Sql) -> std::result::Result<Ledger<'_, Sql>, String> {
        Ledger::open(db)
    }
}

async fn complete(
    sql: SqlStorage,
    env: Env,
    input: CompleteInput,
    now: i64,
) -> std::result::Result<CompleteResult, String> {
    {
        let db = Sql(sql);
        let l = DemandLedger::ledger(&db)?;
        if let Some(done) = l.complete_begin(&input)? {
            return Ok(done);
        }
        let cfg = Config::load(&env).map_err(|p| p.join("; "))?;
        let bucket = env.bucket("MAPS_BUCKET").map_err(|e| e.to_string())?;
        let checked = match verify_archive(&env, &input.key, &input.cell).await {
            Ok(c) => c,
            Err(e) => return Ok(CompleteResult::err(&e)),
        };
        let m_key = cfg.manifest_key().to_string();
        let existing = bucket
            .get(m_key.clone())
            .execute()
            .await
            .map_err(|e| e.to_string())?;
        let mut base = Manifest::empty();
        let mut only_if = Conditional {
            etag_matches: None,
            etag_does_not_match: Some("*".into()),
            uploaded_before: None,
            uploaded_after: None,
        };
        if let Some(obj) = existing {
            let bytes = obj
                .body()
                .ok_or("manifest has no body")?
                .bytes()
                .await
                .map_err(|e| e.to_string())?;
            let Some(parsed) = String::from_utf8(bytes)
                .ok()
                .and_then(|t| parse_manifest(&t))
            else {
                return Ok(CompleteResult::err("manifest_invalid"));
            };
            base = parsed;
            only_if = Conditional {
                etag_matches: Some(obj.etag()),
                etag_does_not_match: None,
                uploaded_before: None,
                uploaded_after: None,
            };
        }
        let built = iso(now);
        let entry = RegionEntry {
            cell: input.cell.clone(),
            key: input.key.clone(),
            build: input.build.chars().take(16).collect(),
            bytes: checked.bytes as f64,
            maxzoom: checked.maxzoom,
            built,
        };
        let next = next_manifest(&base, &entry, input.upstream_url.as_deref(), &input.build);
        let put = bucket
            .put(m_key, next.to_json())
            .http_metadata(worker::HttpMetadata {
                content_type: Some("application/json".into()),
                ..Default::default()
            })
            .only_if(only_if)
            .execute()
            .await;
        match put {
            Ok(_) => {}
            Err(e) => {
                // A failed precondition is a conflict; anything else is a fault.
                let msg = e.to_string();
                if msg.contains("412") || msg.to_lowercase().contains("precondition") {
                    return Ok(CompleteResult::err("manifest_conflict"));
                }
                return Err(msg);
            }
        }
        l.complete_commit(&entry, next.version)?;
        Ok(CompleteResult::Ok {
            manifest_version: i64::try_from(next.version).unwrap_or(0),
        })
    }
}

async fn verify_archive(
    env: &Env,
    key: &str,
    cell: &str,
) -> std::result::Result<maps_core::ledger::Checked, String> {
    {
        let bucket = env.bucket("MAPS_BUCKET").map_err(|e| e.to_string())?;
        let unreadable = |e: String| {
            format!(
                "unreadable_archive: {}",
                e.chars().take(120).collect::<String>()
            )
        };
        let head = bucket
            .head(key)
            .await
            .map_err(|e| unreadable(e.to_string()))?;
        let Some(head) = head else {
            return Err("archive_missing".into());
        };
        // Fresh caches: the object may have just been (re)uploaded under a key
        // this isolate has seen before.
        let caches = Caches::default();
        let source = R2Source {
            bucket,
            key: key.to_string(),
        };
        let header = Archive::new(&source, &caches)
            .header()
            .await
            .map_err(|e| unreadable(e.to_string()))?;
        verify_region_header(&header, head.size(), cell)
    }
}

/// `YYYY-MM-DDTHH:MM:SS.mmmZ`, as `Date.prototype.toISOString`.
fn iso(now_ms: i64) -> String {
    let d = js_sys::Date::new(&wasm_bindgen::JsValue::from_f64(now_ms as f64));
    String::from(d.to_iso_string())
}

impl DurableObject for DemandLedger {
    fn new(state: State, env: Env) -> Self {
        Self { state, env }
    }

    async fn fetch(&self, mut req: Request) -> Result<Response> {
        let path = req.path();
        let body: Value = req.json().await.unwrap_or(Value::Null);
        let fail = |e: String| -> Result<Response> {
            crate::log_error("maps.ledger", json!({"error": e}));
            Response::error("ledger error", 500)
        };
        let db = Sql(self.state.storage().sql());
        let Ok(l) = Self::ledger(&db) else {
            return fail("ledger schema".into());
        };
        let s = |k: &str| {
            body.get(k)
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string()
        };
        match path.as_str() {
            "/record" => match l.record(
                &s("cell"),
                &s("tile"),
                &s("client"),
                &caps_from(&body["caps"]),
                now(),
            ) {
                Ok(o) => json_response(&json!({"outcome": o.as_str()})),
                Err(e) => fail(e),
            },
            "/take_upstream" => match l.take_upstream(body["cap"].as_i64().unwrap_or(0), now()) {
                Ok(ok) => json_response(&json!({"ok": ok})),
                Err(e) => fail(e),
            },
            "/claim" => {
                let lease = uuid();
                match l.claim(
                    body["lease_seconds"].as_f64().unwrap_or(3600.0),
                    now(),
                    &lease,
                ) {
                    Ok(Some(c)) => json_response(&c.to_json()),
                    Ok(None) => Response::empty().map(|r| r.with_status(204)),
                    Err(e) => fail(e),
                }
            }
            "/fail" => {
                match l.fail(
                    &s("lease"),
                    &s("cell"),
                    &s("error"),
                    body["permanent"].as_bool().unwrap_or(false),
                    now(),
                ) {
                    Ok(Some(state)) => json_response(&json!({"ok": true, "state": state})),
                    Ok(None) => json_response(&json!({"ok": false})),
                    Err(e) => fail(e),
                }
            }
            "/rearm" => match l.rearm(&s("cell"), now()) {
                Ok(ok) => json_response(&json!({"ok": ok})),
                Err(e) => fail(e),
            },
            "/state" => match l.state(now()) {
                Ok(v) => json_response(&v),
                Err(e) => fail(e),
            },
            "/complete" => {
                let input = CompleteInput {
                    lease: s("lease"),
                    cell: s("cell"),
                    key: s("key"),
                    build: s("build"),
                    upstream_url: body
                        .get("upstream_url")
                        .and_then(Value::as_str)
                        .map(str::to_string),
                };
                let t = now();
                let (sql, env) = (self.state.storage().sql(), self.env.clone());
                let result = self
                    .state
                    .block_concurrency_while(async move {
                        complete(sql, env, input, t)
                            .await
                            .map_err(worker::Error::RustError)
                    })
                    .await;
                match result {
                    Ok(r) => json_response(&r.to_json()),
                    Err(e) => fail(e.to_string()),
                }
            }
            _ => Response::error("not found", 404),
        }
    }
}

/// A random UUID (v4) from the platform's CSPRNG: `crypto.randomUUID()`.
fn uuid() -> String {
    let global = js_sys::global();
    let crypto =
        js_sys::Reflect::get(&global, &"crypto".into()).unwrap_or(wasm_bindgen::JsValue::NULL);
    let f =
        js_sys::Reflect::get(&crypto, &"randomUUID".into()).unwrap_or(wasm_bindgen::JsValue::NULL);
    f.dyn_ref::<js_sys::Function>()
        .and_then(|f| f.call0(&crypto).ok())
        .and_then(|v| v.as_string())
        .unwrap_or_default()
}
use wasm_bindgen::JsCast;
