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
}

/// All credits. Required by the `ODbL` for anything derived from
/// `OpenStreetMap`.
pub const CREDITS: &[Credit] = &[
    Credit {
        id: "nyuchi-maps",
        text: "Nyuchi Maps",
        url: "https://maps.nyuchi.com",
    },
    Credit {
        id: "osm",
        text: "\u{a9} OpenStreetMap contributors",
        url: "https://www.openstreetmap.org/copyright",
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
        .filter(|c| ids.is_none_or(|ids| ids.contains(&c.id)))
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
        for c in CREDITS {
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
