//! The tile sources this service publishes (mirrors `SOURCES` in
//! `src/sources.ts`): one `PMTiles` archive each.

use crate::tilejson::DEFAULT_SOURCE_ID;

/// One archive, served at `/v1/sources/{id}/...`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SourceDef {
    /// URL-safe id.
    pub id: &'static str,
    /// The archive's object key and the version that keys its cached tiles.
    /// `None` for the base map, whose pointer or vars name them.
    pub archive: Option<(&'static str, &'static str)>,
    /// Credit ids shown for this source; the default credits when `None`.
    pub credit_ids: Option<&'static [&'static str]>,
}

/// Every source, the base map first.
pub const SOURCES: &[SourceDef] = &[
    SourceDef {
        id: DEFAULT_SOURCE_ID,
        archive: None,
        credit_ids: None,
    },
    SourceDef {
        id: "satellite",
        archive: Some(("tiles/satellite/2021-1.pmtiles", "2021-1")),
        credit_ids: Some(&["nyuchi-maps", "worldcover"]),
    },
    SourceDef {
        id: "terrain",
        archive: Some(("tiles/terrain/glo30-1.pmtiles", "glo30-1")),
        credit_ids: Some(&["nyuchi-maps", "copernicus-dem"]),
    },
];

/// The source with this id, or `None`.
#[must_use]
pub fn find(id: &str) -> Option<&'static SourceDef> {
    SOURCES.iter().find(|s| s.id == id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::credits::attribution_html;

    #[test]
    fn finds_by_exact_id() {
        assert_eq!(find("terrain").unwrap().id, "terrain");
        assert!(find("Terrain").is_none());
        assert!(find("").is_none());
    }

    #[test]
    fn a_source_shows_its_own_credits_and_the_base_map_does_not() {
        let html = |id: &str| attribution_html(find(id).unwrap().credit_ids);
        assert!(html("satellite").contains("Copernicus Sentinel data (2021)"));
        assert!(html("terrain").contains("Copernicus WorldDEM-30"));
        assert!(!html(DEFAULT_SOURCE_ID).contains("Copernicus"));
        assert!(html(DEFAULT_SOURCE_ID).contains("OpenStreetMap"));
    }
}
