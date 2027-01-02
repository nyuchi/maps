//! The live base-map archive: the pointer object in R2 when there is one,
//! else `TILES_KEY` and `TILES_VERSION` (mirrors `src/current.ts`).

use std::cell::RefCell;

use maps_core::current::{
    CurrentArchive, POINTER_MAX_BYTES, POINTER_TTL_MS, Pointer, parse_pointer,
};
use serde_json::json;
use worker::Env;

use crate::config::Config;
use crate::log_event;
use crate::regions::now_ms;

struct Held {
    at: f64,
    /// `None`: no pointer object, the vars apply.
    pointer: Option<Pointer>,
}

thread_local! {
    static POINTER: RefCell<Option<Held>> = const { RefCell::new(None) };
}

fn live_or_vars(pointer: Option<&Pointer>, cfg: &Config) -> CurrentArchive {
    pointer.map_or_else(|| cfg.archive_from_vars(), |p| p.live.clone())
}

/// The live base-map archive. The pointer is held in memory for 60 seconds
/// per isolate; a failed or invalid read keeps the last good pointer, or the
/// vars when there is none. An absent pointer means the vars.
pub async fn current_archive(env: &Env, cfg: &Config) -> CurrentArchive {
    let now = now_ms();
    if let Some(a) = POINTER.with(|h| {
        h.borrow()
            .as_ref()
            .filter(|h| now - h.at < POINTER_TTL_MS)
            .map(|h| live_or_vars(h.pointer.as_ref(), cfg))
    }) {
        return a;
    }
    let prior: Option<Option<Pointer>> =
        POINTER.with(|h| h.borrow().as_ref().map(|h| h.pointer.clone()));
    let store = |pointer: Option<Pointer>| {
        let out = live_or_vars(pointer.as_ref(), cfg);
        POINTER.with(|h| *h.borrow_mut() = Some(Held { at: now, pointer }));
        out
    };
    match read_pointer(env, cfg).await {
        // No pointer is the normal state before the first refresh: not logged.
        Ok(None) => store(None),
        Ok(Some(p)) => {
            let changed = prior
                .as_ref()
                .and_then(|o| o.as_ref())
                .is_none_or(|old| old.live.key != p.live.key);
            if changed {
                log_event(
                    "maps.pointer",
                    json!({"result": "loaded", "key": p.live.key, "version": p.live.version}),
                );
            }
            store(Some(p))
        }
        Err(e) => {
            log_event("maps.pointer", json!({"result": "stale", "error": e}));
            store(prior.flatten())
        }
    }
}

/// The build the live archive was cut from, when the pointer states one.
pub async fn current_build(env: &Env, cfg: &Config) -> Option<String> {
    current_archive(env, cfg).await;
    POINTER.with(|h| h.borrow().as_ref()?.pointer.as_ref()?.build.clone())
}

async fn read_pointer(env: &Env, cfg: &Config) -> Result<Option<Pointer>, String> {
    let bucket = env.bucket("MAPS_BUCKET").map_err(|e| e.to_string())?;
    let object = bucket
        .get(cfg.tiles_pointer_key())
        .execute()
        .await
        .map_err(|e| e.to_string())?;
    let Some(object) = object else {
        return Ok(None);
    };
    let body = object.body().ok_or("pointer has no body")?;
    let bytes = body.bytes().await.map_err(|e| e.to_string())?;
    (bytes.len() as u64 <= POINTER_MAX_BYTES)
        .then(|| {
            String::from_utf8(bytes)
                .ok()
                .and_then(|t| parse_pointer(&t))
        })
        .flatten()
        .map(Some)
        .ok_or_else(|| "invalid pointer".to_string())
}
