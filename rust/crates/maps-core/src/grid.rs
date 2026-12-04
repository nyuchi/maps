//! The coverage grid: the z6 tile pyramid (mirrors `src/regions/grid.ts`).
//!
//! A tile at zoom 6 or more belongs to the z6 ancestor ("cell"); a request for
//! any tile of a cell is demand for that cell, so demand deduplicates by
//! construction.

/// Zoom of the grid.
pub const GRID_ZOOM: u32 = 6;
/// Deepest zoom a region archive holds.
pub const REGION_MAXZOOM: u32 = 14;

/// One cell of the grid.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Cell {
    pub x: u64,
    pub y: u64,
}

/// `6/x/y`.
#[must_use]
pub fn cell_id(c: Cell) -> String {
    format!("{GRID_ZOOM}/{}/{}", c.x, c.y)
}

/// Parse `6/x/y` (1 or 2 digits each, inside the grid).
#[must_use]
pub fn parse_cell(id: &str) -> Option<Cell> {
    let rest = id.strip_prefix("6/")?;
    let (x, y) = rest.split_once('/')?;
    let ok = |s: &str| (1..=2).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_digit());
    if !ok(x) || !ok(y) {
        return None;
    }
    let (x, y): (u64, u64) = (x.parse().ok()?, y.parse().ok()?);
    let side = 1u64 << GRID_ZOOM;
    (x < side && y < side).then_some(Cell { x, y })
}

/// The cell of a tile at zoom `z` >= `GRID_ZOOM`.
#[must_use]
pub fn cell_of(z: u32, x: u64, y: u64) -> Cell {
    let shift = z - GRID_ZOOM;
    Cell {
        x: x >> shift,
        y: y >> shift,
    }
}

#[allow(clippy::cast_precision_loss)]
fn lon(x: u64) -> f64 {
    (x as f64 / f64::from(1u32 << GRID_ZOOM)) * 360.0 - 180.0
}

#[allow(clippy::cast_precision_loss)]
fn lat(y: u64) -> f64 {
    let n = std::f64::consts::PI
        - (2.0 * std::f64::consts::PI * y as f64) / f64::from(1u32 << GRID_ZOOM);
    n.sinh().atan() * 180.0 / std::f64::consts::PI
}

/// `[west, south, east, north]` of a cell, in degrees.
#[must_use]
pub fn cell_bbox(c: Cell) -> [f64; 4] {
    [lon(c.x), lat(c.y + 1), lon(c.x + 1), lat(c.y)]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cells() {
        assert_eq!(parse_cell("6/33/34"), Some(Cell { x: 33, y: 34 }));
        assert!(parse_cell("6/64/0").is_none());
        assert!(parse_cell("6/033/0").is_none());
        assert!(parse_cell("7/1/1").is_none());
        assert!(parse_cell("6/1").is_none());
        assert_eq!(cell_of(8, 135, 140), Cell { x: 33, y: 35 });
        assert_eq!(cell_of(6, 5, 7), Cell { x: 5, y: 7 });
        assert_eq!(cell_id(Cell { x: 5, y: 7 }), "6/5/7");
    }

    #[test]
    fn bbox_matches_the_typescript_formula() {
        let [w, s, e, n] = cell_bbox(Cell { x: 33, y: 34 });
        assert!((w - 5.625).abs() < 1e-9 && (e - 11.25).abs() < 1e-9);
        assert!(s < n);
        assert!(
            n < 0.0 && s < -10.0,
            "y 34 and 35 are in the southern hemisphere"
        );
    }
}
