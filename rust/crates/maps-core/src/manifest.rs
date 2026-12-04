//! The regions manifest and where a tile lives (mirrors
//! `src/regions/manifest.ts`).

use std::collections::{HashMap, HashSet};

use serde_json::Value;

use crate::grid::{Cell, GRID_ZOOM, REGION_MAXZOOM, cell_bbox, cell_id, cell_of, parse_cell};
use crate::pmtiles::Header;

/// One stored region.
#[derive(Debug, Clone, PartialEq)]
pub struct RegionEntry {
    pub cell: String,
    pub key: String,
    pub build: String,
    pub bytes: f64,
    pub maxzoom: u32,
    pub built: String,
}

/// The manifest object (`tiles/regions.json`).
#[derive(Debug, Clone, PartialEq)]
pub struct Manifest {
    pub version: u64,
    pub updated: String,
    pub upstream: Option<(String, String)>,
    /// Exact cells of the primary archive; when absent its header bounds apply.
    pub primary: Option<Vec<String>>,
    pub regions: Vec<RegionEntry>,
}

impl Manifest {
    /// No regions yet.
    #[must_use]
    pub fn empty() -> Self {
        Self {
            version: 0,
            updated: String::new(),
            upstream: None,
            primary: None,
            regions: vec![],
        }
    }

    /// Serialise as the TypeScript ledger writes it (`JSON.stringify(.., null, 2)`
    /// with keys in the order `version, grid_zoom, updated, upstream?, primary?,
    /// regions`).
    #[must_use]
    pub fn to_json(&self) -> String {
        let mut obj = serde_json::Map::new();
        obj.insert("version".into(), self.version.into());
        obj.insert("grid_zoom".into(), GRID_ZOOM.into());
        obj.insert("updated".into(), self.updated.clone().into());
        if let Some((url, build)) = &self.upstream {
            obj.insert(
                "upstream".into(),
                serde_json::json!({"url": url, "build": build}),
            );
        }
        if let Some(cells) = &self.primary {
            obj.insert("primary".into(), serde_json::json!({"cells": cells}));
        }
        let regions: Vec<Value> = self
            .regions
            .iter()
            .map(|r| {
                serde_json::json!({
                    "cell": r.cell, "key": r.key, "build": r.build,
                    "bytes": crate::json::num(r.bytes), "maxzoom": r.maxzoom, "built": r.built
                })
            })
            .collect();
        obj.insert("regions".into(), regions.into());
        serde_json::to_string_pretty(&Value::Object(obj)).unwrap_or_default()
    }
}

/// `tiles/regions/6-<x>-<y>-<build>.pmtiles`
#[must_use]
pub fn region_key_matches_cell(key: &str, cell: &str) -> bool {
    let Some(rest) = key.strip_prefix("tiles/regions/6-") else {
        return false;
    };
    let Some(rest) = rest.strip_suffix(".pmtiles") else {
        return false;
    };
    let mut parts = rest.splitn(3, '-');
    let (Some(x), Some(y), Some(build)) = (parts.next(), parts.next(), parts.next()) else {
        return false;
    };
    let digits = |s: &str| (1..=2).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_digit());
    if !digits(x)
        || !digits(y)
        || !(1..=16).contains(&build.len())
        || !build.bytes().all(|b| b.is_ascii_alphanumeric())
    {
        return false;
    }
    let Some(c) = parse_cell(cell) else {
        return false;
    };
    x.parse::<u64>().ok() == Some(c.x) && y.parse::<u64>().ok() == Some(c.y)
}

fn as_integer(v: &Value) -> Option<u64> {
    if let Some(n) = v.as_u64() {
        return Some(n);
    }
    let f = v.as_f64()?;
    (f.fract() == 0.0 && (0.0..9.0e15).contains(&f)).then(|| {
        #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
        let n = f as u64;
        n
    })
}

fn str_or_empty(v: Option<&Value>) -> String {
    v.and_then(Value::as_str).unwrap_or("").to_string()
}

/// Strict parse: `None` for anything that is not a valid manifest.
#[must_use]
pub fn parse_manifest(text: &str) -> Option<Manifest> {
    let raw: Value = serde_json::from_str(text).ok()?;
    let raw = raw.as_object()?;
    let version = as_integer(raw.get("version")?)?;
    if raw.get("grid_zoom")?.as_u64() != Some(u64::from(GRID_ZOOM)) {
        return None;
    }
    let regions = raw.get("regions")?.as_array()?;
    let mut out = Manifest {
        version,
        updated: str_or_empty(raw.get("updated")),
        upstream: None,
        primary: None,
        regions: vec![],
    };
    if let Some(up) = raw.get("upstream").and_then(Value::as_object)
        && let Some(url) = up.get("url").and_then(Value::as_str)
    {
        out.upstream = Some((url.to_string(), str_or_empty(up.get("build"))));
    }
    if let Some(cells) = raw
        .get("primary")
        .and_then(Value::as_object)
        .and_then(|p| p.get("cells"))
        .and_then(Value::as_array)
    {
        let mut list = Vec::new();
        for c in cells {
            let s = c.as_str()?;
            parse_cell(s)?;
            list.push(s.to_string());
        }
        out.primary = Some(list);
    }
    for r in regions {
        let r = r.as_object()?;
        let cell = r.get("cell")?.as_str()?;
        parse_cell(cell)?;
        let key = r.get("key")?.as_str()?;
        if !region_key_matches_cell(key, cell) {
            return None;
        }
        let maxzoom = r
            .get("maxzoom")
            .and_then(Value::as_f64)
            .filter(|m| *m <= f64::from(REGION_MAXZOOM))
            .map_or(REGION_MAXZOOM, |m| {
                #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
                let z = m.max(0.0) as u32;
                z
            });
        out.regions.push(RegionEntry {
            cell: cell.to_string(),
            key: key.to_string(),
            build: str_or_empty(r.get("build")),
            bytes: r.get("bytes").and_then(Value::as_f64).unwrap_or(0.0),
            maxzoom,
            built: str_or_empty(r.get("built")),
        });
    }
    Some(out)
}

/// A manifest indexed for lookups.
#[derive(Debug, Clone)]
pub struct Loaded {
    pub manifest: Manifest,
    primary_cells: Option<HashSet<String>>,
    by_cell: HashMap<String, RegionEntry>,
}

impl Loaded {
    /// Index a manifest.
    #[must_use]
    pub fn new(manifest: Manifest) -> Self {
        let primary_cells = manifest
            .primary
            .as_ref()
            .map(|c| c.iter().cloned().collect());
        let by_cell = manifest
            .regions
            .iter()
            .map(|r| (r.cell.clone(), r.clone()))
            .collect();
        Self {
            manifest,
            primary_cells,
            by_cell,
        }
    }
}

/// Where a tile lives.
#[derive(Debug, Clone, PartialEq)]
pub enum Classification {
    Primary,
    Region(RegionEntry),
    Missing(Cell),
}

fn intersects(a: [f64; 4], h: &Header) -> bool {
    a[0] < h.max_lon && a[2] > h.min_lon && a[1] < h.max_lat && a[3] > h.min_lat
}

/// Below the grid zoom, or deeper than a region holds, the primary archive
/// answers as it always did and no demand is ever created.
#[must_use]
pub fn classify(state: &Loaded, header: &Header, z: u32, x: u64, y: u64) -> Classification {
    if !(GRID_ZOOM..=REGION_MAXZOOM).contains(&z) {
        return Classification::Primary;
    }
    let cell = cell_of(z, x, y);
    let id = cell_id(cell);
    let in_primary = state
        .primary_cells
        .as_ref()
        .map_or_else(|| intersects(cell_bbox(cell), header), |s| s.contains(&id));
    if in_primary {
        return Classification::Primary;
    }
    if let Some(region) = state.by_cell.get(&id)
        && z <= region.maxzoom
    {
        return Classification::Region(region.clone());
    }
    Classification::Missing(cell)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pmtiles::{Compression, TileType};

    fn header(b: [f64; 4]) -> Header {
        Header {
            root_dir_offset: 0,
            root_dir_length: 0,
            json_metadata_offset: 0,
            json_metadata_length: 0,
            leaf_dirs_offset: 0,
            leaf_dirs_length: 0,
            tile_data_offset: 0,
            tile_data_length: 0,
            num_addressed_tiles: 1,
            num_tile_entries: 1,
            num_tile_contents: 1,
            clustered: true,
            internal_compression: Compression::Gzip,
            tile_compression: Compression::Gzip,
            tile_type: TileType::Mvt,
            min_zoom: 0,
            max_zoom: 15,
            min_lon: b[0],
            min_lat: b[1],
            max_lon: b[2],
            max_lat: b[3],
            center_zoom: 0,
            center_lon: 0.0,
            center_lat: 0.0,
            etag: None,
        }
    }

    const GOOD: &str = r#"{"version":3,"grid_zoom":6,"updated":"2026-01-01T00:00:00.000Z",
      "upstream":{"url":"https://u.example/p.pmtiles","build":"b1"},
      "regions":[{"cell":"6/33/34","key":"tiles/regions/6-33-34-b1.pmtiles","build":"b1","bytes":1234,"maxzoom":14,"built":"x"}]}"#;

    #[test]
    fn parses_a_valid_manifest() {
        let m = parse_manifest(GOOD).unwrap();
        assert_eq!(m.version, 3);
        assert_eq!(m.regions.len(), 1);
        assert_eq!(m.upstream.as_ref().unwrap().1, "b1");
        assert_eq!(parse_manifest(&m.to_json()).unwrap(), m, "round-trips");
    }

    #[test]
    fn rejects_invalid_manifests() {
        for bad in [
            "not json",
            "[]",
            r#"{"version":-1,"grid_zoom":6,"regions":[]}"#,
            r#"{"version":1,"grid_zoom":7,"regions":[]}"#,
            r#"{"version":1,"grid_zoom":6}"#,
            r#"{"version":1.5,"grid_zoom":6,"regions":[]}"#,
            r#"{"version":1,"grid_zoom":6,"regions":[{"cell":"6/1/1","key":"tiles/regions/6-2-2-b.pmtiles"}]}"#,
            r#"{"version":1,"grid_zoom":6,"regions":[{"cell":"6/99/1","key":"tiles/regions/6-99-1-b.pmtiles"}]}"#,
            r#"{"version":1,"grid_zoom":6,"primary":{"cells":["nope"]},"regions":[]}"#,
        ] {
            assert!(parse_manifest(bad).is_none(), "{bad}");
        }
    }

    #[test]
    fn maxzoom_is_capped() {
        let m = parse_manifest(r#"{"version":1,"grid_zoom":6,"regions":[{"cell":"6/1/1","key":"tiles/regions/6-1-1-b.pmtiles","maxzoom":20}]}"#).unwrap();
        assert_eq!(m.regions[0].maxzoom, 14);
    }

    #[test]
    fn region_keys_are_named_after_their_cell() {
        assert!(region_key_matches_cell(
            "tiles/regions/6-33-34-abc123.pmtiles",
            "6/33/34"
        ));
        assert!(!region_key_matches_cell(
            "tiles/regions/6-33-34-abc123.pmtiles",
            "6/33/35"
        ));
        assert!(!region_key_matches_cell(
            "tiles/regions/../6-33-34-a.pmtiles",
            "6/33/34"
        ));
        assert!(!region_key_matches_cell(
            "tiles/regions/6-33-34-.pmtiles",
            "6/33/34"
        ));
        assert!(!region_key_matches_cell(
            "tiles/regions/6-33-34-a_b.pmtiles",
            "6/33/34"
        ));
    }

    #[test]
    fn classification() {
        let h = header([0.0, -5.0, 20.0, 20.0]);
        let loaded = Loaded::new(parse_manifest(GOOD).unwrap());
        // Below the grid zoom and deeper than a region holds: always primary.
        assert_eq!(classify(&loaded, &h, 5, 0, 0), Classification::Primary);
        assert_eq!(classify(&loaded, &h, 15, 0, 0), Classification::Primary);
        // z8 tile in cell 6/33/34, which a region holds.
        assert!(matches!(
            classify(&loaded, &h, 8, 33 * 4, 34 * 4),
            Classification::Region(_)
        ));
        // A cell far outside the primary bounds, with no region: missing.
        assert_eq!(
            classify(&loaded, &h, 6, 0, 0),
            Classification::Missing(Cell { x: 0, y: 0 })
        );
        // A cell inside the primary bounds is primary.
        assert_eq!(classify(&loaded, &h, 6, 33, 32), Classification::Primary);
        // The z8 tile of the stored cell (outside those bounds) is a region tile.
        // With an explicit primary cell list, only those cells are primary.
        let mut m = parse_manifest(GOOD).unwrap();
        m.primary = Some(vec!["6/33/32".into()]);
        let l = Loaded::new(m);
        assert_eq!(classify(&l, &h, 6, 33, 32), Classification::Primary);
        assert!(matches!(
            classify(&l, &h, 6, 33, 33),
            Classification::Missing(_)
        ));
    }
}
