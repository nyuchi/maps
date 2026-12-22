//! Edge cache and per-client rate limit helpers.

use web_sys::Response;
use worker::{Env, Request};

use crate::fault::R;
use crate::js;

/// The rate limit check (`src/ratelimit.ts`): fails open, and never limits a
/// request with no `CF-Connecting-IP`.
pub async fn check_rate_limit(env: &Env, req: &Request) -> R<Option<Response>> {
    let Ok(limiter) = env.rate_limiter("RATE_LIMITER") else {
        return Ok(None);
    };
    let Some(ip) = req.headers().get("CF-Connecting-IP").ok().flatten() else {
        return Ok(None);
    };
    match limiter.limit(maps_core::http::client_key(&ip)).await {
        Ok(outcome) if !outcome.success => Ok(Some(js::json_error(
            429,
            "rate_limited",
            &[("Retry-After", "60")],
        )?)),
        Ok(_) => Ok(None),
        Err(e) => {
            crate::log_error(
                "rate_limiter_failed",
                serde_json::json!({"error": e.to_string()}),
            );
            Ok(None)
        }
    }
}
