//! Thin helpers over the Workers JavaScript objects. Responses are built as
//! `web_sys::Response` so `encodeBody: "manual"` (already-compressed tile
//! bytes) and streamed bodies behave exactly as in the TypeScript Worker.

use js_sys::{Array, Object, Reflect, Uint8Array};
use wasm_bindgen::{JsCast, JsValue};
use wasm_bindgen_futures::JsFuture;
use web_sys::{Headers, Response, ResponseInit};
use worker::{Error, Result};

/// A response body.
pub enum Body {
    Empty,
    Bytes(Vec<u8>),
    Text(String),
    Stream(web_sys::ReadableStream),
}

fn js_err(what: &str, e: &JsValue) -> Error {
    Error::RustError(format!("{what}: {e:?}"))
}

/// Build a response. `encodeBody` is "manual" whenever a Content-Encoding is
/// set: the bytes are already compressed and must not be compressed again.
///
/// # Errors
/// A JavaScript error.
pub fn response(status: u16, headers: &[(&str, &str)], body: Body) -> Result<Response> {
    let h = Headers::new().map_err(|e| js_err("headers", &e))?;
    for (k, v) in headers {
        h.set(k, v).map_err(|e| js_err("header", &e))?;
    }
    build(status, "", h, body)
}

/// Build from a prepared `Headers`.
///
/// # Errors
/// A JavaScript error.
pub fn build(status: u16, status_text: &str, headers: Headers, body: Body) -> Result<Response> {
    let manual = headers.has("Content-Encoding").unwrap_or(false);
    build_with(status, status_text, headers, body, manual)
}

/// Like [`build`], with `encodeBody: "manual"` chosen by the caller.
///
/// # Errors
/// A JavaScript error.
pub fn build_with(
    status: u16,
    status_text: &str,
    headers: Headers,
    body: Body,
    manual: bool,
) -> Result<Response> {
    let init = ResponseInit::new();
    init.set_status(status);
    if !status_text.is_empty() {
        init.set_status_text(status_text);
    }
    init.set_headers(&headers);
    if manual {
        Reflect::set(&init, &"encodeBody".into(), &"manual".into())
            .map_err(|e| js_err("encodeBody", &e))?;
    }
    let res = match body {
        Body::Empty => Response::new_with_opt_str_and_init(None, &init),
        Body::Text(t) => Response::new_with_opt_str_and_init(Some(&t), &init),
        Body::Bytes(b) => {
            let arr = Uint8Array::from(b.as_slice());
            Response::new_with_opt_buffer_source_and_init(Some(arr.as_ref()), &init)
        }
        Body::Stream(s) => Response::new_with_opt_readable_stream_and_init(Some(&s), &init),
    };
    res.map_err(|e| js_err("response", &e))
}

/// Copy a response (for example from the Cache API) with mutable headers,
/// keeping `encodeBody: "manual"` for already-compressed bodies.
///
/// # Errors
/// A JavaScript error.
pub fn rebuild(res: &Response) -> Result<Response> {
    let headers = Headers::new_with_headers(&res.headers()).map_err(|e| js_err("headers", &e))?;
    let body = res.body().map_or(Body::Empty, Body::Stream);
    build(res.status(), &res.status_text(), headers, body)
}

/// A JSON error: `{"error": code}`; Cache-Control defaults to `no-store`.
///
/// # Errors
/// A JavaScript error.
pub fn json_error(status: u16, code: &str, extra: &[(&str, &str)]) -> Result<Response> {
    let mut h: Vec<(&str, &str)> = extra.to_vec();
    h.push(("Content-Type", "application/json; charset=utf-8"));
    if !h
        .iter()
        .any(|(k, _)| k.eq_ignore_ascii_case("cache-control"))
    {
        h.push(("Cache-Control", maps_core::http::NO_STORE));
    }
    response(status, &h, Body::Text(maps_core::http::error_body(code)))
}

/// A JSON body with a content-hash `ETag` and 304 handling.
///
/// # Errors
/// A JavaScript error.
pub fn json_response(
    text: String,
    cache_control: &str,
    if_none_match: Option<&str>,
) -> Result<Response> {
    let etag = maps_core::http::json_etag(&text);
    let headers = [
        ("Content-Type", "application/json; charset=utf-8"),
        ("Cache-Control", cache_control),
        ("ETag", etag.as_str()),
    ];
    if maps_core::http::etag_matches(if_none_match, &etag) {
        return response(304, &headers, Body::Empty);
    }
    response(200, &headers, Body::Text(text))
}

/// `await` a JS promise.
///
/// # Errors
/// The rejection.
pub async fn await_js(promise: JsValue) -> Result<JsValue> {
    // `Promise.resolve` also adopts a thenable (an RPC call returns one, not a
    // `Promise`).
    JsFuture::from(js_sys::Promise::resolve(&promise))
        .await
        .map_err(|e| js_err("promise", &e))
}

/// `caches.default`.
///
/// # Errors
/// When the Cache API is unavailable.
pub fn edge_cache() -> Result<JsValue> {
    let caches =
        Reflect::get(&js_sys::global(), &"caches".into()).map_err(|e| js_err("caches", &e))?;
    Reflect::get(&caches, &"default".into()).map_err(|e| js_err("caches.default", &e))
}

fn call(target: &JsValue, method: &str, args: &[JsValue]) -> Result<JsValue> {
    let f: js_sys::Function = Reflect::get(target, &method.into())
        .map_err(|e| js_err(method, &e))?
        .dyn_into()
        .map_err(|_| Error::RustError(format!("{method} is not a function")))?;
    let arr = Array::new();
    for a in args {
        arr.push(a);
    }
    f.apply(target, &arr).map_err(|e| js_err(method, &e))
}

/// `cache.match(url)`.
///
/// # Errors
/// A JavaScript error.
pub async fn cache_match(cache: &JsValue, key: &str) -> Result<Option<Response>> {
    let v = await_js(call(cache, "match", &[key.into()])?).await?;
    Ok(v.dyn_into::<Response>().ok())
}

/// `cache.put(url, response)`.
///
/// # Errors
/// A JavaScript error.
pub async fn cache_put(cache: &JsValue, key: &str, res: &Response) -> Result<()> {
    await_js(call(cache, "put", &[key.into(), res.into()])?)
        .await
        .map(|_| ())
}

/// A plain object from pairs.
#[must_use]
pub fn object(pairs: &[(&str, JsValue)]) -> Object {
    let o = Object::new();
    for (k, v) in pairs {
        let _ = Reflect::set(&o, &(*k).into(), v);
    }
    o
}

/// `bucket.get(key, { onlyIf: headers })` on the raw binding: R2 evaluates the
/// request's conditional headers itself, so a matching `If-None-Match` never
/// transfers the body. Returns the R2 object (with `body` unless the
/// precondition stopped it) or `None` when absent.
///
/// # Errors
/// A JavaScript error.
pub async fn r2_get_conditional(
    bucket: &JsValue,
    key: &str,
    request_headers: &Headers,
) -> Result<Option<JsValue>> {
    let opts = object(&[("onlyIf", request_headers.into())]);
    let v = await_js(call(bucket, "get", &[key.into(), opts.into()])?).await?;
    Ok((!v.is_null() && !v.is_undefined()).then_some(v))
}

/// A string property of a JS object.
#[must_use]
pub fn prop_str(obj: &JsValue, name: &str) -> Option<String> {
    Reflect::get(obj, &name.into()).ok()?.as_string()
}

/// A property of a JS object, when set (not null/undefined).
#[must_use]
pub fn prop(obj: &JsValue, name: &str) -> Option<JsValue> {
    Reflect::get(obj, &name.into())
        .ok()
        .filter(|v| !v.is_null() && !v.is_undefined())
}
