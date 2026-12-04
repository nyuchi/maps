//! The Servers API's signing vectors (`maps_origin_vectors.json`, copied from
//! nyuchi-servers-api): the Rust verifier must accept what the Rust signer
//! produces, byte for byte. The secrets in the file are placeholders.

use maps_core::originauth::{InvalidReason, KeyRing, NonceTable, Verdict, verify};
use serde_json::Value;

#[test]
fn every_published_vector_verifies() {
    let doc: Value =
        serde_json::from_str(include_str!("fixtures/maps_origin_vectors.json")).unwrap();
    let vectors = doc["vectors"].as_array().unwrap();
    assert!(vectors.len() >= 3);
    for v in vectors {
        let (kid, secret) = (v["kid"].as_str().unwrap(), v["secret"].as_str().unwrap());
        let (method, target) = (v["method"].as_str().unwrap(), v["target"].as_str().unwrap());
        let (t, nonce, sig) = (
            v["t"].as_u64().unwrap(),
            v["nonce"].as_str().unwrap(),
            v["v1"].as_str().unwrap(),
        );
        let ring = KeyRing::parse(&format!("{kid}:{secret}"));
        let header = format!("kid={kid},t={t},n={nonce},v1={sig}");
        let mut nonces = NonceTable::default();
        #[allow(clippy::cast_precision_loss)]
        let now = t as f64;
        assert_eq!(
            verify(Some(&header), method, target, &ring, 60.0, now, &mut nonces),
            Verdict::Ok {
                kid: kid.to_string()
            },
            "{target}"
        );
        // The same header with any other target, or a flipped bit, fails.
        let other = format!("{target}x");
        let mut nonces = NonceTable::default();
        assert_eq!(
            verify(Some(&header), method, &other, &ring, 60.0, now, &mut nonces),
            Verdict::Invalid(InvalidReason::BadSignature)
        );
    }
}
