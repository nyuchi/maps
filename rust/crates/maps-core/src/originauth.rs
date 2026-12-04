//! Origin authentication: only the Nyuchi Servers API may call `/v1` here
//! (mirrors `src/originauth.ts`, scheme `v1`).
//!
//! ```text
//! X-Nyuchi-Origin: kid=<key id>,t=<unix seconds>,n=<nonce>,v1=<hex>
//! v1        = hex( HMAC-SHA256( secret(kid), canonical ) )
//! canonical = "nyuchi-origin-v1" "\n" METHOD "\n" TARGET "\n" t "\n" n "\n" kid
//! ```

use std::collections::HashMap;

use hmac::{Hmac, KeyInit, Mac};
use sha2::Sha256;

use crate::json;

/// Request header carrying the credential.
pub const ORIGIN_HEADER: &str = "X-Nyuchi-Origin";
/// Response header (log mode) naming the verdict.
pub const RESULT_HEADER: &str = "X-Origin-Auth";

/// How `ORIGIN_AUTH` is set.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    Off,
    Log,
    Enforce,
}

/// Why a credential was rejected. Logged only; never sent to the caller.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InvalidReason {
    Malformed,
    NoKeys,
    UnknownKey,
    Expired,
    BadSignature,
    Replayed,
}

impl InvalidReason {
    /// Stable name for logs.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Malformed => "malformed",
            Self::NoKeys => "no_keys",
            Self::UnknownKey => "unknown_key",
            Self::Expired => "expired",
            Self::BadSignature => "bad_signature",
            Self::Replayed => "replayed",
        }
    }
}

/// The outcome of checking a request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Verdict {
    Ok { kid: String },
    Missing,
    Invalid(InvalidReason),
}

impl Verdict {
    /// `ok`, `missing` or `invalid` (the `X-Origin-Auth` value).
    #[must_use]
    pub fn result(&self) -> &'static str {
        match self {
            Self::Ok { .. } => "ok",
            Self::Missing => "missing",
            Self::Invalid(_) => "invalid",
        }
    }
}

const DEFAULT_WINDOW_SECONDS: f64 = 60.0;
const MIN_WINDOW_SECONDS: f64 = 5.0;
const MAX_WINDOW_SECONDS: f64 = 300.0;
const MIN_SECRET_LENGTH: usize = 16;
const MAX_NONCES: usize = 10_000;
const MAX_HEADER_LENGTH: usize = 256;

/// Parse `ORIGIN_AUTH`. Anything unknown fails closed (`Enforce`); the second
/// value is true when the setting was not recognised (so the caller logs it).
#[must_use]
pub fn mode(raw: Option<&str>) -> (Mode, bool) {
    let raw = raw.unwrap_or("").trim().to_ascii_lowercase();
    match raw.as_str() {
        "" | "off" => (Mode::Off, false),
        "log" => (Mode::Log, false),
        "enforce" => (Mode::Enforce, false),
        _ => (Mode::Enforce, true),
    }
}

/// `ORIGIN_AUTH_WINDOW_SECONDS`: 5 to 300, default 60.
#[must_use]
pub fn window_seconds(raw: Option<&str>) -> f64 {
    let n: f64 = raw.map_or(f64::NAN, |s| {
        let t = s.trim();
        if t.is_empty() {
            0.0
        } else {
            t.parse().unwrap_or(f64::NAN)
        }
    });
    if !n.is_finite() || n <= 0.0 {
        return DEFAULT_WINDOW_SECONDS;
    }
    n.clamp(MIN_WINDOW_SECONDS, MAX_WINDOW_SECONDS)
}

fn is_kid(s: &str) -> bool {
    (1..=32).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn is_nonce(s: &str) -> bool {
    (16..=64).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// Verification keys: `ORIGIN_AUTH_KEYS` is `kid:secret,kid:secret`.
#[derive(Debug, Default, Clone)]
pub struct KeyRing(HashMap<String, Vec<u8>>);

impl KeyRing {
    /// Parse the secret. Short secrets and malformed key ids are ignored.
    #[must_use]
    pub fn parse(source: &str) -> Self {
        let mut ring = HashMap::new();
        for entry in source.split(',') {
            let Some(at) = entry.find(':') else { continue };
            if at < 1 {
                continue;
            }
            let kid = entry[..at].trim();
            let secret = entry[at + 1..].trim();
            if !is_kid(kid) || secret.encode_utf16().count() < MIN_SECRET_LENGTH {
                continue;
            }
            ring.insert(kid.to_string(), secret.as_bytes().to_vec());
        }
        Self(ring)
    }

    /// True when no usable key is configured.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
}

/// Best-effort, per isolate only (see `src/originauth.ts` for the trade-off).
#[derive(Debug, Default)]
pub struct NonceTable {
    seen: HashMap<String, f64>,
    order: Vec<String>,
}

impl NonceTable {
    /// False when this nonce was already seen inside its lifetime.
    pub fn remember(&mut self, key: &str, now: f64, ttl: f64) -> bool {
        if let Some(until) = self.seen.get(key)
            && *until > now
        {
            return false;
        }
        self.seen.remove(key);
        if self.seen.len() >= MAX_NONCES {
            self.seen.retain(|_, exp| *exp > now);
            // Still full: drop the oldest entries.
            let mut drop_n = self.seen.len().saturating_sub(MAX_NONCES - 1);
            if drop_n > 0 {
                self.order.retain(|k| self.seen.contains_key(k));
                for k in self.order.clone() {
                    if drop_n == 0 {
                        break;
                    }
                    self.seen.remove(&k);
                    drop_n -= 1;
                }
            }
        }
        self.order.retain(|k| k != key);
        self.order.push(key.to_string());
        self.seen.insert(key.to_string(), now + ttl);
        true
    }

    /// Forget every nonce.
    pub fn clear(&mut self) {
        self.seen.clear();
        self.order.clear();
    }
}

struct Parsed<'a> {
    kid: &'a str,
    t_raw: &'a str,
    t: f64,
    n: &'a str,
    sig: Vec<u8>,
}

fn from_hex(hex: &str) -> Option<Vec<u8>> {
    (0..hex.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&hex[i..i + 2], 16).ok())
        .collect()
}

fn parse_header(value: &str) -> Option<Parsed<'_>> {
    if value.len() > MAX_HEADER_LENGTH {
        return None;
    }
    let mut fields: HashMap<&str, &str> = HashMap::new();
    for part in value.split(',') {
        let eq = part.find('=')?;
        if eq < 1 {
            return None;
        }
        let name = part[..eq].trim();
        if fields.contains_key(name) {
            return None;
        }
        fields.insert(name, part[eq + 1..].trim());
    }
    let kid = *fields.get("kid")?;
    let t = *fields.get("t")?;
    let n = *fields.get("n")?;
    let v1 = *fields.get("v1")?;
    if kid.is_empty() || t.is_empty() || n.is_empty() || v1.is_empty() {
        return None;
    }
    if !is_kid(kid) || !(1..=12).contains(&t.len()) || !t.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    if !is_nonce(n) || v1.len() != 64 || !v1.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    {
        return None;
    }
    Some(Parsed {
        kid,
        t_raw: t,
        t: t.parse().ok()?,
        n,
        sig: from_hex(v1)?,
    })
}

/// The exact string both sides sign.
#[must_use]
pub fn canonical_string(method: &str, target: &str, t: &str, nonce: &str, kid: &str) -> String {
    [
        "nyuchi-origin-v1",
        &method.to_ascii_uppercase(),
        target,
        t,
        nonce,
        kid,
    ]
    .join("\n")
}

/// Verify the credential on a request. `now` is Unix seconds.
#[must_use]
pub fn verify(
    header: Option<&str>,
    method: &str,
    target: &str,
    ring: &KeyRing,
    window: f64,
    now: f64,
    nonces: &mut NonceTable,
) -> Verdict {
    let Some(header) = header else {
        return Verdict::Missing;
    };
    let Some(p) = parse_header(header) else {
        return Verdict::Invalid(InvalidReason::Malformed);
    };
    if ring.is_empty() {
        return Verdict::Invalid(InvalidReason::NoKeys);
    }
    // Always do the HMAC, whatever else is wrong, so the answer's timing does
    // not separate a bad key id or a stale timestamp from a bad signature.
    let key = ring.0.get(p.kid);
    let secret: &[u8] = key.map_or(&[0u8; 32], Vec::as_slice);
    let data = canonical_string(method, target, p.t_raw, p.n, p.kid);
    let signed = Hmac::<Sha256>::new_from_slice(secret).is_ok_and(|mut mac| {
        mac.update(data.as_bytes());
        // verify_slice compares in constant time.
        mac.verify_slice(&p.sig).is_ok()
    });
    if key.is_none() {
        return Verdict::Invalid(InvalidReason::UnknownKey);
    }
    if !signed {
        return Verdict::Invalid(InvalidReason::BadSignature);
    }
    if (now - p.t).abs() > window {
        return Verdict::Invalid(InvalidReason::Expired);
    }
    if !nonces.remember(&format!("{}:{}", p.kid, p.n), now, window * 2.0 + 1.0) {
        return Verdict::Invalid(InvalidReason::Replayed);
    }
    Verdict::Ok {
        kid: p.kid.to_string(),
    }
}

/// The RFC 9457 body of a 401. Never says which part was wrong.
#[must_use]
pub fn unauthorized_body() -> String {
    json::to_string(&json::object([
        ("type", "about:blank".into()),
        ("title", "Unauthorized".into()),
        ("status", 401.into()),
        ("detail", "A valid credential is required.".into()),
    ]))
}

/// `WWW-Authenticate` of a 401.
pub const WWW_AUTHENTICATE: &str = "Nyuchi-Origin realm=\"maps-origin\"";

/// A coarse route name for logs: bounded, with no coordinates or query.
#[must_use]
pub fn route_class(path: &str) -> String {
    let Some(rest) = path.strip_prefix("/v1/") else {
        return "other".into();
    };
    let rest = rest
        .strip_prefix("sources/")
        .and_then(|r| r.split_once('/').map(|(_, tail)| tail))
        .unwrap_or(rest);
    let class: String = rest
        .chars()
        .take_while(|c| *c != '/' && *c != '.')
        .collect();
    if class.is_empty() {
        "other".into()
    } else {
        class
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SECRET: &str = "test-secret-0123456789abcdef";
    const NONCE: &str = "AAAAAAAAAAAAAAAAAAAAAA";
    const SIG: &str = "1531768216d79431dc3b6689f96c5699c7188dabb7c8506346845d3af0f23ab6";
    const TARGET: &str = "/v1/tiles/3/4/5.mvt?x=1";

    fn header(kid: &str, t: &str, n: &str, sig: &str) -> String {
        format!("kid={kid},t={t},n={n},v1={sig}")
    }

    fn ring() -> KeyRing {
        KeyRing::parse(&format!("k1:{SECRET}"))
    }

    fn run(h: Option<&str>, now: f64, nonces: &mut NonceTable) -> Verdict {
        verify(h, "GET", TARGET, &ring(), 60.0, now, nonces)
    }

    #[test]
    fn the_published_known_answer_verifies() {
        let h = header("k1", "1700000000", NONCE, SIG);
        let mut n = NonceTable::default();
        assert_eq!(
            run(Some(&h), 1_700_000_010.0, &mut n),
            Verdict::Ok { kid: "k1".into() }
        );
    }

    #[test]
    fn replay_inside_the_window_is_refused() {
        let h = header("k1", "1700000000", NONCE, SIG);
        let mut n = NonceTable::default();
        assert!(matches!(
            run(Some(&h), 1_700_000_010.0, &mut n),
            Verdict::Ok { .. }
        ));
        assert_eq!(
            run(Some(&h), 1_700_000_011.0, &mut n),
            Verdict::Invalid(InvalidReason::Replayed)
        );
    }

    #[test]
    fn rejections() {
        let mut n = NonceTable::default();
        let good = header("k1", "1700000000", NONCE, SIG);
        assert_eq!(run(None, 0.0, &mut n), Verdict::Missing);
        assert_eq!(
            run(Some("nonsense"), 0.0, &mut n),
            Verdict::Invalid(InvalidReason::Malformed)
        );
        assert_eq!(
            run(Some(&good), 1_700_000_100.0, &mut n),
            Verdict::Invalid(InvalidReason::Expired)
        );
        assert_eq!(
            run(Some(&good), 1_699_999_000.0, &mut n),
            Verdict::Invalid(InvalidReason::Expired)
        );
        let bad = header("k1", "1700000000", NONCE, &"0".repeat(64));
        assert_eq!(
            run(Some(&bad), 1_700_000_000.0, &mut n),
            Verdict::Invalid(InvalidReason::BadSignature)
        );
        let unknown = header("zz", "1700000000", NONCE, SIG);
        assert_eq!(
            run(Some(&unknown), 1_700_000_000.0, &mut n),
            Verdict::Invalid(InvalidReason::UnknownKey)
        );
        // The signature covers the method and the target.
        let v = verify(
            Some(&good),
            "POST",
            TARGET,
            &ring(),
            60.0,
            1_700_000_000.0,
            &mut n,
        );
        assert_eq!(v, Verdict::Invalid(InvalidReason::BadSignature));
        let v = verify(
            Some(&good),
            "GET",
            "/v1/tiles/3/4/5.mvt",
            &ring(),
            60.0,
            1_700_000_000.0,
            &mut n,
        );
        assert_eq!(v, Verdict::Invalid(InvalidReason::BadSignature));
        let none = KeyRing::parse("");
        let v = verify(
            Some(&good),
            "GET",
            TARGET,
            &none,
            60.0,
            1_700_000_000.0,
            &mut n,
        );
        assert_eq!(v, Verdict::Invalid(InvalidReason::NoKeys));
    }

    #[test]
    fn malformed_headers() {
        let mut n = NonceTable::default();
        let cases = [
            header("k1", "1700000000", "short", SIG),
            header("k1", "17000000000000", NONCE, SIG),
            header("k1", "1700000000", NONCE, &SIG.to_uppercase()),
            header("bad kid", "1700000000", NONCE, SIG),
            format!("{},kid=k2", header("k1", "1700000000", NONCE, SIG)),
            format!("kid=k1,t=1700000000,n={NONCE}"),
            "x".repeat(300),
        ];
        for h in cases {
            assert_eq!(
                run(Some(&h), 1_700_000_000.0, &mut n),
                Verdict::Invalid(InvalidReason::Malformed),
                "{h}"
            );
        }
    }

    #[test]
    fn keyring_ignores_weak_and_malformed_entries() {
        let r = KeyRing::parse(
            "a:short, :nokid,b:0123456789abcdef0123, c-d:0123456789abcdef0123,bad kid:0123456789abcdef0123",
        );
        let mut ids: Vec<_> = r.0.keys().cloned().collect();
        ids.sort();
        assert_eq!(ids, vec!["b", "c-d"]);
    }

    #[test]
    fn modes_and_windows() {
        assert_eq!(mode(None), (Mode::Off, false));
        assert_eq!(mode(Some(" Log ")), (Mode::Log, false));
        assert_eq!(mode(Some("enforce")), (Mode::Enforce, false));
        assert_eq!(
            mode(Some("enfroce")),
            (Mode::Enforce, true),
            "a typo fails closed"
        );
        assert!((window_seconds(None) - 60.0).abs() < f64::EPSILON);
        assert!((window_seconds(Some("1")) - 5.0).abs() < f64::EPSILON);
        assert!((window_seconds(Some("999")) - 300.0).abs() < f64::EPSILON);
        assert!((window_seconds(Some("x")) - 60.0).abs() < f64::EPSILON);
        assert!((window_seconds(Some("-3")) - 60.0).abs() < f64::EPSILON);
        assert!((window_seconds(Some("90")) - 90.0).abs() < f64::EPSILON);
    }

    #[test]
    fn route_classes_carry_no_coordinates() {
        assert_eq!(route_class("/v1/tiles/3/4/5.mvt"), "tiles");
        assert_eq!(route_class("/v1/tiles.json"), "tiles");
        assert_eq!(route_class("/v1/sources/basemap/tiles/3/4/5.mvt"), "tiles");
        assert_eq!(route_class("/v1/styles/light.json"), "styles");
        assert_eq!(route_class("/health"), "other");
    }

    #[test]
    fn nonce_table_is_bounded() {
        let mut t = NonceTable::default();
        for i in 0..(MAX_NONCES + 50) {
            assert!(t.remember(&format!("k:{i}"), 1000.0, 100.0));
        }
        assert!(t.seen.len() <= MAX_NONCES);
    }
}
