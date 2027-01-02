//! What is stored in full and how old its data is (mirrors `src/coverage.ts`).

use serde_json::Value;

use crate::json::{num, object, to_string};
use crate::manifest::Manifest;

/// `20261227` as `2026-12-27`; `None` for anything that is not a build date.
#[must_use]
pub fn build_date(build: &str) -> Option<String> {
    (build.len() == 8 && build.bytes().all(|b| b.is_ascii_digit()))
        .then(|| format!("{}-{}-{}", &build[..4], &build[4..6], &build[6..]))
}

/// The body of `GET /coverage.json`. No manifest: on-demand regions are off.
#[must_use]
pub fn coverage(main_build: Option<&str>, manifest: Option<&Manifest>) -> String {
    let date = |b: &str| build_date(b).map_or(Value::Null, Value::from);
    let added: Vec<Value> = manifest
        .map(|m| m.regions.as_slice())
        .unwrap_or_default()
        .iter()
        .map(|r| {
            object([
                ("tile", r.cell.clone().into()),
                ("build", date(&r.build)),
                ("bytes", num(r.bytes)),
            ])
        })
        .collect();
    to_string(&object([
        ("main", object([("build", date(main_build.unwrap_or("")))])),
        ("added", added.into()),
    ]))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::manifest::parse_manifest;

    #[test]
    fn dates() {
        assert_eq!(build_date("20261227").as_deref(), Some("2026-12-27"));
        for bad in ["", "b1", "2026122", "202612270", "2026122x", "2026\u{e9}22"] {
            assert!(build_date(bad).is_none(), "accepted {bad}");
        }
    }

    #[test]
    fn body() {
        let m = parse_manifest(
            r#"{"version":1,"grid_zoom":6,"regions":[
                {"cell":"6/30/24","key":"tiles/regions/6-30-24-20261127.pmtiles",
                 "build":"20261127","bytes":242703234}]}"#,
        )
        .unwrap();
        assert_eq!(
            coverage(Some("20261227"), Some(&m)),
            r#"{"main":{"build":"2026-12-27"},"added":[{"tile":"6/30/24","build":"2026-11-27","bytes":242703234}]}"#
        );
        assert_eq!(
            coverage(None, None),
            r#"{"main":{"build":null},"added":[]}"#
        );
    }
}
