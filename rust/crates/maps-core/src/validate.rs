//! Input validation (mirrors `src/validate.ts`).
//!
//! Every path piece that reaches R2 or the `PMTiles` reader is matched against
//! a strict pattern first, so nothing user-supplied can form a different
//! object key (no "..", no "/", no encoded separators).

/// Deepest zoom a tile request may name.
pub const MAX_ZOOM: u32 = 22;

/// A validated tile request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TileRequest {
    pub z: u32,
    pub x: u64,
    pub y: u64,
    pub ext: String,
}

/// A validated sprite request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SpriteRequest {
    pub name: String,
    pub retina: bool,
    /// `json` or `png`.
    pub ext: &'static str,
}

fn is_digit_run(s: &str, max_len: usize) -> bool {
    !s.is_empty() && s.len() <= max_len && s.bytes().all(|b| b.is_ascii_digit())
}

/// `0` or a number with no leading zero, at most 8 digits.
fn is_int(s: &str) -> bool {
    is_digit_run(s, 8) && (s == "0" || !s.starts_with('0'))
}

/// `[a-z][a-z0-9-]{0,31}`
#[must_use]
pub fn is_name(s: &str) -> bool {
    let b = s.as_bytes();
    (1..=32).contains(&b.len())
        && b[0].is_ascii_lowercase()
        && b[1..]
            .iter()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'-')
}

/// Parse z / x / "y.ext". `None` when anything is out of range.
#[must_use]
pub fn parse_tile(z: &str, x: &str, file: &str) -> Option<TileRequest> {
    let (y, ext) = file.split_once('.')?;
    if !matches!(ext, "mvt" | "png" | "jpg" | "webp" | "avif" | "mlt") {
        return None;
    }
    if !is_int(y) || !is_int(z) || !is_int(x) {
        return None;
    }
    let zn: u32 = z.parse().ok()?;
    let xn: u64 = x.parse().ok()?;
    let yn: u64 = y.parse().ok()?;
    if zn > MAX_ZOOM {
        return None;
    }
    let side = 1u64 << zn;
    if xn >= side || yn >= side {
        return None;
    }
    Some(TileRequest {
        z: zn,
        x: xn,
        y: yn,
        ext: ext.to_string(),
    })
}

/// `name.json` -> `name`.
#[must_use]
pub fn parse_style_file(file: &str) -> Option<&str> {
    let name = file.strip_suffix(".json")?;
    is_name(name).then_some(name)
}

/// `name[@2x].json|png`.
#[must_use]
pub fn parse_sprite_file(file: &str) -> Option<SpriteRequest> {
    let (stem, ext) = file.rsplit_once('.')?;
    let ext = match ext {
        "json" => "json",
        "png" => "png",
        _ => return None,
    };
    let (name, retina) = stem
        .strip_suffix("@2x")
        .map_or((stem, false), |n| (n, true));
    is_name(name).then(|| SpriteRequest {
        name: name.to_string(),
        retina,
        ext,
    })
}

/// `[A-Za-z0-9][A-Za-z0-9 _-]{0,63}`
fn is_font_name(s: &str) -> bool {
    let b = s.as_bytes();
    (1..=64).contains(&b.len())
        && b[0].is_ascii_alphanumeric()
        && b[1..]
            .iter()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b' ' | b'_' | b'-'))
}

/// A font stack is 1 to 4 comma-separated font names.
#[must_use]
pub fn parse_font_stack(stack: &str) -> Option<Vec<&str>> {
    let names: Vec<&str> = stack.split(',').collect();
    if names.is_empty() || names.len() > 4 {
        return None;
    }
    names.iter().all(|n| is_font_name(n)).then_some(names)
}

/// "0-255.pbf" -> "0-255". Start must not exceed end.
#[must_use]
pub fn parse_font_range(file: &str) -> Option<String> {
    let body = file.strip_suffix(".pbf")?;
    let (a, b) = body.split_once('-')?;
    if !is_digit_run(a, 5) || !is_digit_run(b, 5) {
        return None;
    }
    let (an, bn): (u32, u32) = (a.parse().ok()?, b.parse().ok()?);
    (an <= bn).then(|| format!("{a}-{b}"))
}

/// `lang` query: absent or empty is "en"; otherwise 2 or 3 lower-case letters.
#[must_use]
pub fn parse_lang(value: Option<&str>) -> Option<String> {
    match value {
        None | Some("") => Some("en".to_string()),
        Some(v) if (2..=3).contains(&v.len()) && v.bytes().all(|b| b.is_ascii_lowercase()) => {
            Some(v.to_string())
        }
        Some(_) => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tiles_must_be_canonical_and_inside_the_grid() {
        assert_eq!(
            parse_tile("2", "1", "3.mvt"),
            Some(TileRequest {
                z: 2,
                x: 1,
                y: 3,
                ext: "mvt".into()
            })
        );
        assert!(
            parse_tile("2", "4", "0.mvt").is_none(),
            "x outside the grid"
        );
        assert!(
            parse_tile("2", "0", "4.mvt").is_none(),
            "y outside the grid"
        );
        assert!(parse_tile("02", "0", "0.mvt").is_none(), "leading zero");
        assert!(parse_tile("0", "00", "0.mvt").is_none());
        assert!(parse_tile("0", "0", "00.mvt").is_none());
        assert!(parse_tile("23", "0", "0.mvt").is_none(), "zoom over 22");
        assert!(parse_tile("22", "4194303", "4194303.mvt").is_some());
        assert!(parse_tile("0", "0", "0.pbf").is_none(), "unknown extension");
        assert!(parse_tile("0", "0", "0").is_none());
        assert!(parse_tile("0", "0", "0.mvt.gz").is_none());
        assert!(parse_tile("0", "0", "-1.mvt").is_none());
        assert!(
            parse_tile("0", "0", "123456789.mvt").is_none(),
            "nine digits"
        );
        for ext in ["mvt", "png", "jpg", "webp", "avif", "mlt"] {
            assert!(parse_tile("0", "0", &format!("0.{ext}")).is_some());
        }
    }

    #[test]
    fn names_styles_and_sprites() {
        assert!(
            is_name("light") && is_name("a-1") && !is_name("1a") && !is_name("A") && !is_name("")
        );
        assert!(!is_name(&"a".repeat(33)) && is_name(&"a".repeat(32)));
        assert_eq!(parse_style_file("dark.json"), Some("dark"));
        assert_eq!(parse_style_file("dark.png"), None);
        assert_eq!(parse_style_file("Dark.json"), None);
        let s = parse_sprite_file("light@2x.png").unwrap();
        assert_eq!((s.name.as_str(), s.retina, s.ext), ("light", true, "png"));
        let s = parse_sprite_file("light.json").unwrap();
        assert_eq!((s.name.as_str(), s.retina, s.ext), ("light", false, "json"));
        assert!(parse_sprite_file("light@3x.png").is_none());
        assert!(parse_sprite_file("light.gif").is_none());
    }

    #[test]
    fn fonts() {
        assert_eq!(
            parse_font_stack("Noto Sans Regular,Noto Sans Italic"),
            Some(vec!["Noto Sans Regular", "Noto Sans Italic"])
        );
        assert!(parse_font_stack("a,b,c,d,e").is_none());
        assert!(parse_font_stack("a,,b").is_none());
        assert!(parse_font_stack("../x").is_none());
        assert!(parse_font_stack("a/b").is_none());
        assert!(parse_font_stack(" a").is_none());
        assert_eq!(parse_font_range("0-255.pbf").as_deref(), Some("0-255"));
        assert!(parse_font_range("256-0.pbf").is_none());
        assert!(parse_font_range("0-255.png").is_none());
        assert!(parse_font_range("0-123456.pbf").is_none());
    }

    #[test]
    fn lang() {
        assert_eq!(parse_lang(None).as_deref(), Some("en"));
        assert_eq!(parse_lang(Some("")).as_deref(), Some("en"));
        assert_eq!(parse_lang(Some("sw")).as_deref(), Some("sw"));
        assert_eq!(parse_lang(Some("fil")).as_deref(), Some("fil"));
        assert!(parse_lang(Some("e")).is_none());
        assert!(parse_lang(Some("EN")).is_none());
        assert!(parse_lang(Some("en-US")).is_none());
        assert!(parse_lang(Some("abcd")).is_none());
    }
}
