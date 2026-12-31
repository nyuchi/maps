//! `TileJSON` 3.0.0 for one source (mirrors `tileJson` in `src/index.ts`).

use serde_json::Value;

use crate::credits::attribution_html;
use crate::json::{num, object, to_string};
use crate::pmtiles::Header;

/// Web Mercator limits: what a tile client may ask for anywhere.
pub const WORLD_BOUNDS: [f64; 4] = [-180.0, -85.0511, 180.0, 85.0511];
/// The id of the default source, at the short URLs.
pub const DEFAULT_SOURCE_ID: &str = "basemap";

/// What `TileJSON` needs to know about the source and the deployment.
pub struct Params<'a> {
    pub source_id: &'a str,
    pub base: &'a str,
    pub ext: &'a str,
    /// `vector_layers` from the archive metadata (vector tiles only).
    pub vector_layers: Option<Vec<Value>>,
    /// On-demand regions are on: the default source says "the world".
    pub regions_on: bool,
    /// Credit ids to show; the default credits when `None`.
    pub credit_ids: Option<&'a [&'a str]>,
}

/// The JSON text, exactly as `JSON.stringify` prints it.
#[must_use]
pub fn tilejson(header: &Header, p: &Params<'_>) -> String {
    let is_default = p.source_id == DEFAULT_SOURCE_ID;
    let prefix = if is_default {
        format!("{}/v1/tiles", p.base)
    } else {
        format!("{}/v1/sources/{}/tiles", p.base, p.source_id)
    };
    let name = if is_default {
        "Nyuchi Maps".to_string()
    } else {
        format!("Nyuchi Maps {}", p.source_id)
    };
    let bounds = if is_default && p.regions_on {
        WORLD_BOUNDS
    } else {
        [
            header.min_lon,
            header.min_lat,
            header.max_lon,
            header.max_lat,
        ]
    };
    let mut doc = serde_json::Map::new();
    doc.insert("tilejson".into(), "3.0.0".into());
    doc.insert("name".into(), name.into());
    doc.insert("scheme".into(), "xyz".into());
    doc.insert(
        "tiles".into(),
        Value::Array(vec![format!("{prefix}/{{z}}/{{x}}/{{y}}.{}", p.ext).into()]),
    );
    if p.ext == "mvt" {
        doc.insert(
            "vector_layers".into(),
            Value::Array(p.vector_layers.clone().unwrap_or_default()),
        );
    }
    doc.insert("attribution".into(), attribution_html(p.credit_ids).into());
    doc.insert("minzoom".into(), header.min_zoom.into());
    doc.insert("maxzoom".into(), header.max_zoom.into());
    doc.insert(
        "bounds".into(),
        Value::Array(bounds.iter().map(|b| num(*b)).collect()),
    );
    doc.insert(
        "center".into(),
        Value::Array(vec![
            num(header.center_lon),
            num(header.center_lat),
            header.center_zoom.into(),
        ]),
    );
    let _ = object([]);
    to_string(&Value::Object(doc))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pmtiles::{Compression, TileType};

    fn header() -> Header {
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
            min_lon: -17.5,
            min_lat: -35.5,
            max_lon: 52.0,
            max_lat: 38.25,
            center_zoom: 3,
            center_lon: 17.5,
            center_lat: 0.0,
            etag: None,
        }
    }

    #[test]
    fn matches_the_typescript_shape_and_key_order() {
        let p = Params {
            source_id: "basemap",
            base: "https://maps.nyuchi.com",
            ext: "mvt",
            vector_layers: Some(vec![
                serde_json::json!({"id":"water","fields":{"kind":"String"},"minzoom":0,"maxzoom":15}),
            ]),
            regions_on: false,
            credit_ids: None,
        };
        let text = tilejson(&header(), &p);
        assert_eq!(
            text,
            "{\"tilejson\":\"3.0.0\",\"name\":\"Nyuchi Maps\",\"scheme\":\"xyz\",\"tiles\":[\"https://maps.nyuchi.com/v1/tiles/{z}/{x}/{y}.mvt\"],\"vector_layers\":[{\"id\":\"water\",\"fields\":{\"kind\":\"String\"},\"minzoom\":0,\"maxzoom\":15}],\"attribution\":\"<a href=\\\"https://maps.nyuchi.com\\\">Nyuchi Maps</a> | <a href=\\\"https://www.openstreetmap.org/copyright\\\">\u{a9} OpenStreetMap contributors</a>\",\"minzoom\":0,\"maxzoom\":15,\"bounds\":[-17.5,-35.5,52,38.25],\"center\":[17.5,0,3]}"
        );
    }

    #[test]
    fn regions_on_means_the_world_for_the_default_source_only() {
        let mk = |id, on| Params {
            source_id: id,
            base: "https://b",
            ext: "mvt",
            vector_layers: None,
            regions_on: on,
            credit_ids: None,
        };
        assert!(
            tilejson(&header(), &mk("basemap", true))
                .contains("\"bounds\":[-180,-85.0511,180,85.0511]")
        );
        assert!(tilejson(&header(), &mk("places", true)).contains("\"bounds\":[-17.5,"));
        let t = tilejson(&header(), &mk("places", false));
        assert!(
            t.contains("\"name\":\"Nyuchi Maps places\"")
                && t.contains("/v1/sources/places/tiles/{z}/{x}/{y}.mvt")
        );
    }

    #[test]
    fn raster_sources_have_no_vector_layers() {
        let mut p = Params {
            source_id: "basemap",
            base: "https://b",
            ext: "png",
            vector_layers: None,
            regions_on: false,
            credit_ids: None,
        };
        assert!(!tilejson(&header(), &p).contains("vector_layers"));
        p.ext = "mvt";
        assert!(tilejson(&header(), &p).contains("\"vector_layers\":[]"));
    }
}
