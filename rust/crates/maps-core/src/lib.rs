//! Host-independent logic of the Nyuchi Maps origin.
//!
//! Everything here is pure Rust with no Cloudflare types, so it is tested
//! natively with `cargo test`. The `maps-worker` crate binds it to R2, the
//! Cache API, Durable Objects and the Workers runtime.
//!
//! The contract it implements is the one of the TypeScript Worker in `src/`
//! (the OpenAPI file in `openapi/openapi.yaml` and `docs/tile-contract.md`);
//! parity is proven by golden files and replayed traffic, see
//! `rust/README.md`.

pub mod allowlist;
pub mod cors;
pub mod coverage;
pub mod credits;
pub mod current;
pub mod grid;
pub mod http;
pub mod json;
pub mod ledger;
pub mod manifest;
pub mod originauth;
pub mod pmtiles;
pub mod sources;
pub mod styles;
pub mod tilejson;
pub mod validate;
pub mod web;
