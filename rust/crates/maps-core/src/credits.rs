//! The ONE place attribution strings live (mirrors `src/credits.ts`).

/// One credit shown with the map.
#[derive(Debug, Clone, Copy)]
pub struct Credit {
    /// Stable id, unique in the list.
    pub id: &'static str,
    /// The text shown to people.
    pub text: &'static str,
    /// Where the credit links to.
    pub url: &'static str,
    /// Shown only for the sources that name it (`sources.rs`), not by default.
    pub by_source: bool,
}

/// All credits. Required by the `ODbL` for anything derived from
/// `OpenStreetMap`.
pub const CREDITS: &[Credit] = &[
    Credit {
        id: "nyuchi-maps",
        text: "Nyuchi Maps",
        url: "https://maps.nyuchi.com",
        by_source: false,
    },
    Credit {
        id: "osm",
        text: "\u{a9} OpenStreetMap contributors",
        url: "https://www.openstreetmap.org/copyright",
        by_source: false,
    },
    Credit {
        id: "worldcover",
        text: "ESA WorldCover project 2021 / Contains modified Copernicus Sentinel data (2021) processed by ESA WorldCover consortium",
        url: "https://esa-worldcover.org",
        by_source: true,
    },
    Credit {
        id: "copernicus-dem",
        text: "Produced using Copernicus WorldDEM-30 \u{a9} DLR e.V. 2010-2014 and \u{a9} Airbus Defence and Space GmbH 2014-2018 provided under COPERNICUS by the European Union and ESA; all rights reserved",
        url: "https://registry.opendata.aws/copernicus-dem/",
        by_source: true,
    },
];

fn escape_html(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

/// HTML for `TileJSON` / `MapLibre` attribution controls.
#[must_use]
pub fn attribution_html(ids: Option<&[&str]>) -> String {
    CREDITS
        .iter()
        .filter(|c| ids.map_or(!c.by_source, |ids| ids.contains(&c.id)))
        .map(|c| {
            format!(
                "<a href=\"{}\">{}</a>",
                escape_html(c.url),
                escape_html(c.text)
            )
        })
        .collect::<Vec<_>>()
        .join(" | ")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_credit_appears_once() {
        let html = attribution_html(None);
        for c in CREDITS.iter().filter(|c| !c.by_source) {
            assert_eq!(html.matches(c.text).count(), 1, "{}", c.id);
        }
        assert_eq!(
            html,
            "<a href=\"https://maps.nyuchi.com\">Nyuchi Maps</a> | <a href=\"https://www.openstreetmap.org/copyright\">\u{a9} OpenStreetMap contributors</a>"
        );
    }

    #[test]
    fn ids_select_credits() {
        assert_eq!(attribution_html(Some(&["osm"])).matches("<a ").count(), 1);
    }
}
