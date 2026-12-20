//! Nyuchi Maps origin: the Rust port of the TypeScript Worker in `src/`.
//!
//! The same routes, validation, headers, status codes and error bodies as the
//! TypeScript Worker (`openapi/openapi.yaml` is the contract). Request order
//! mirrors the Hono app: CORS, origin auth on `/v1`, then `/health`, the
//! dashboard, `/openapi.json`, the region builder's calls, the rate limiter on
//! `/v1`, and the `/v1` handlers.

mod config;
mod current;
mod edge;
mod fault;
mod js;
mod ledger_do;
mod r2;
mod regions;
mod routes;
mod web;

use worker::{Context, Env, Request, event};

pub use ledger_do::DemandLedger;

/// Log one structured line (Workers Observability indexes the fields).
pub fn log_event(event: &str, fields: serde_json::Value) {
    let mut obj = serde_json::Map::new();
    obj.insert("event".into(), event.into());
    if let serde_json::Value::Object(extra) = fields {
        obj.extend(extra);
    }
    worker::console_log!("{}", serde_json::Value::Object(obj));
}

/// Log an error line.
pub fn log_error(event: &str, fields: serde_json::Value) {
    let mut obj = serde_json::Map::new();
    obj.insert("event".into(), event.into());
    obj.insert("level".into(), "error".into());
    if let serde_json::Value::Object(extra) = fields {
        obj.extend(extra);
    }
    worker::console_error!("{}", serde_json::Value::Object(obj));
}

#[event(fetch)]
async fn fetch(req: Request, env: Env, ctx: Context) -> worker::Result<web_sys::Response> {
    console_error_panic_hook::set_once();
    routes::handle(req, env, ctx).await
}
