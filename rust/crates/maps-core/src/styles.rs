//! Map styles. A style is a pure function of (name, base URL, lang). The
//! templates under `golden/styles/` are generated from the TypeScript
//! implementation's own `@protomaps/basemaps` dependency by
//! `scripts/gen-rust-golden.mjs`, which proves for every 2 and 3 letter
//! language code that substituting `@@BASE@@` and `@@LANG@@` reproduces the
//! library's output byte for byte.

use std::collections::HashMap;
use std::sync::LazyLock;

/// Style names this service publishes.
pub const STYLE_NAMES: [&str; 4] = ["light", "dark", "satellite", "terrain"];

macro_rules! template {
    ($style:literal, $class:literal) => {
        (
            ($style, $class),
            include_str!(concat!("../golden/styles/", $style, ".", $class, ".json")),
        )
    };
}

macro_rules! class_templates {
    ($style:literal) => {
        [
            template!($style, "default"),
            template!($style, "ar"),
            template!($style, "bg"),
            template!($style, "el"),
            template!($style, "en"),
            template!($style, "he"),
            template!($style, "hi"),
            template!($style, "ja"),
            template!($style, "ko"),
            template!($style, "zh-Hans"),
        ]
    };
}

static TEMPLATES: LazyLock<HashMap<(&'static str, &'static str), &'static str>> =
    LazyLock::new(|| {
        class_templates!("light")
            .into_iter()
            .chain(class_templates!("dark"))
            .chain(class_templates!("satellite"))
            .chain(class_templates!("terrain"))
            .collect()
    });

static CLASSES: LazyLock<(String, HashMap<String, String>)> = LazyLock::new(|| {
    #[derive(serde::Deserialize)]
    struct Table {
        default: String,
        langs: HashMap<String, String>,
    }
    let t: Table = serde_json::from_str(include_str!("../golden/styles/classes.json"))
        .expect("golden/styles/classes.json is valid");
    (t.default, t.langs)
});

/// The style JSON text, exactly as `JSON.stringify` prints it. `None` for an
/// unknown style name. `base` must be an origin (no quotes or backslashes) and
/// `lang` a validated 2 or 3 letter code.
#[must_use]
pub fn style_json(name: &str, base: &str, lang: &str) -> Option<String> {
    let style = *STYLE_NAMES.iter().find(|s| **s == name)?;
    let (default, langs) = &*CLASSES;
    let class = langs.get(lang).map_or(default.as_str(), String::as_str);
    let template = TEMPLATES.get(&(style, class))?;
    Some(template.replace("@@BASE@@", base).replace("@@LANG@@", lang))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_class_in_the_table_has_a_template() {
        let (default, langs) = &*CLASSES;
        for class in std::iter::once(default).chain(langs.values()) {
            for style in STYLE_NAMES {
                assert!(
                    TEMPLATES.contains_key(&(style, class.as_str())),
                    "{style}.{class}"
                );
            }
        }
    }

    #[test]
    fn substitutes_the_base_and_the_language() {
        let s = style_json("light", "https://maps.nyuchi.com", "sn").unwrap();
        let v: serde_json::Value = serde_json::from_str(&s).unwrap();
        assert_eq!(v["version"], 8);
        assert_eq!(v["name"], "Nyuchi basemap light");
        assert_eq!(
            v["sources"]["protomaps"]["url"],
            "https://maps.nyuchi.com/v1/tiles.json"
        );
        assert_eq!(
            v["glyphs"],
            "https://maps.nyuchi.com/v1/fonts/{fontstack}/{range}.pbf"
        );
        assert_eq!(v["sprite"], "https://maps.nyuchi.com/v1/sprites/light");
        assert!(s.contains("name:sn\""));
        assert!(!s.contains("@@"));
    }

    #[test]
    fn the_new_styles_read_their_sources() {
        for (name, kind) in [("satellite", "raster"), ("terrain", "raster-dem")] {
            let s = style_json(name, "https://maps.nyuchi.com", "sn").unwrap();
            let v: serde_json::Value = serde_json::from_str(&s).unwrap();
            assert_eq!(v["sources"][name]["type"], kind);
            assert_eq!(
                v["sources"][name]["url"],
                format!("https://maps.nyuchi.com/v1/sources/{name}/tiles.json")
            );
        }
    }

    #[test]
    fn no_third_party_host_appears() {
        for name in STYLE_NAMES {
            let s = style_json(name, "https://maps.nyuchi.com", "en").unwrap();
            let mut rest = s.as_str();
            while let Some(i) = rest.find("https://") {
                assert!(
                    rest[i..].starts_with("https://maps.nyuchi.com"),
                    "{}",
                    &rest[i..i + 40]
                );
                rest = &rest[i + 8..];
            }
        }
    }

    #[test]
    fn unknown_styles_are_none() {
        assert!(style_json("sepia", "https://x", "en").is_none());
    }

    #[test]
    fn script_classes_differ() {
        let ja = style_json("light", "https://x", "ja").unwrap();
        let sn = style_json("light", "https://x", "sn").unwrap();
        assert_ne!(ja.len(), sn.len());
    }
}
