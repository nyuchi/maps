//! The demand ledger against a real in-memory `SQLite`: the scenarios of
//! `test/regions.test.ts` (abuse caps, builder protocol) plus the checks the
//! Worker relies on.

use maps_core::grid::{cell_bbox, parse_cell};
use maps_core::ledger::{
    Caps, CompleteInput, CompleteResult, Db, Ledger, RecordOutcome as O, Row, Val, day_of,
    next_manifest, verify_region_header,
};
use maps_core::manifest::{Manifest, RegionEntry};
use maps_core::pmtiles::{Compression, Header, TileType};
use rusqlite::Connection;
use rusqlite::types::ValueRef;

struct Mem(Connection);

impl Mem {
    fn new() -> Self {
        Self(Connection::open_in_memory().unwrap())
    }
}

impl Db for Mem {
    fn exec(&self, sql: &str, params: &[Val]) -> Result<Vec<Row>, String> {
        if params.is_empty()
            && sql.contains(';')
            && !sql.trim_start().to_uppercase().starts_with("SELECT")
        {
            self.0.execute_batch(sql).map_err(|e| e.to_string())?;
            return Ok(vec![]);
        }
        let mut stmt = self.0.prepare(sql).map_err(|e| e.to_string())?;
        let names: Vec<String> = stmt.column_names().map(ToString::to_string).collect();
        let bound: Vec<rusqlite::types::Value> = params
            .iter()
            .map(|p| match p {
                Val::Null => rusqlite::types::Value::Null,
                Val::Int(n) => rusqlite::types::Value::Integer(*n),
                Val::Text(s) => rusqlite::types::Value::Text(s.clone()),
            })
            .collect();
        let mut rows = stmt
            .query(rusqlite::params_from_iter(bound))
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        while let Some(r) = rows.next().map_err(|e| e.to_string())? {
            let mut row = Row::new();
            for (i, n) in names.iter().enumerate() {
                let v = match r.get_ref(i).map_err(|e| e.to_string())? {
                    ValueRef::Null => Val::Null,
                    ValueRef::Integer(n) => Val::Int(n),
                    ValueRef::Text(t) => Val::Text(String::from_utf8_lossy(t).into_owned()),
                    ValueRef::Real(f) => Val::Int(f as i64),
                    ValueRef::Blob(_) => Val::Null,
                };
                row.insert(n.clone(), v);
            }
            out.push(row);
        }
        Ok(out)
    }
}

const NOW: i64 = 1_790_000_000_000;

fn caps() -> Caps {
    Caps {
        min_tiles: 1,
        ..Caps::default()
    }
}

fn demand(l: &Ledger<'_, Mem>, c: &Caps, cell: &str, tile: &str, client: &str) -> O {
    l.record(cell, tile, client, c, NOW).unwrap()
}

#[test]
fn caps_cells_promoted_per_client_per_day() {
    let db = Mem::new();
    let l = Ledger::open(&db).unwrap();
    let c = Caps {
        ip_cells_per_day: 2,
        ..caps()
    };
    assert_eq!(demand(&l, &c, "6/1/1", "8/4/4", "a"), O::Recorded);
    assert_eq!(demand(&l, &c, "6/1/2", "8/4/8", "a"), O::Recorded);
    assert_eq!(demand(&l, &c, "6/1/3", "8/4/12", "a"), O::IpCapped);
    assert_eq!(
        demand(&l, &c, "6/1/3", "8/4/12", "b"),
        O::Recorded,
        "another client is unaffected"
    );
}

#[test]
fn caps_hits_per_client_per_day() {
    let db = Mem::new();
    let l = Ledger::open(&db).unwrap();
    let c = Caps {
        ip_hits_per_day: 2,
        ..caps()
    };
    assert_eq!(demand(&l, &c, "6/2/1", "8/8/4", "a"), O::Recorded);
    assert_eq!(demand(&l, &c, "6/2/1", "8/8/5", "a"), O::Duplicate);
    assert_eq!(demand(&l, &c, "6/2/2", "8/8/8", "a"), O::IpCapped);
}

#[test]
fn caps_new_cells_per_day_and_the_backlog() {
    let db = Mem::new();
    let l = Ledger::open(&db).unwrap();
    let c = Caps {
        new_cells_per_day: 1,
        ..caps()
    };
    assert_eq!(demand(&l, &c, "6/3/1", "8/12/4", "a"), O::Recorded);
    assert_eq!(demand(&l, &c, "6/3/2", "8/12/8", "b"), O::GlobalCapped);

    let db = Mem::new();
    let l = Ledger::open(&db).unwrap();
    let c = Caps {
        max_pending: 1,
        ..caps()
    };
    assert_eq!(demand(&l, &c, "6/4/1", "8/16/4", "a"), O::Recorded);
    assert_eq!(demand(&l, &c, "6/4/2", "8/16/8", "b"), O::BacklogFull);
}

#[test]
fn a_cell_is_queued_only_after_enough_distinct_tiles() {
    let db = Mem::new();
    let l = Ledger::open(&db).unwrap();
    let c = Caps {
        min_tiles: 3,
        ..Caps::default()
    };
    assert_eq!(demand(&l, &c, "6/9/9", "8/36/36", "a"), O::BelowThreshold);
    assert_eq!(
        demand(&l, &c, "6/9/9", "8/36/36", "b"),
        O::BelowThreshold,
        "the same tile counts once"
    );
    assert_eq!(demand(&l, &c, "6/9/9", "8/36/37", "c"), O::BelowThreshold);
    assert_eq!(demand(&l, &c, "6/9/9", "8/37/36", "d"), O::Recorded);
    assert_eq!(demand(&l, &c, "6/9/9", "8/37/37", "e"), O::Duplicate);
}

#[test]
fn invalid_input_never_creates_demand() {
    let db = Mem::new();
    let l = Ledger::open(&db).unwrap();
    assert_eq!(demand(&l, &caps(), "6/64/0", "8/0/0", "a"), O::Invalid);
    assert_eq!(demand(&l, &caps(), "nope", "8/0/0", "a"), O::Invalid);
    assert_eq!(
        demand(&l, &caps(), "6/1/1", &"x".repeat(25), "a"),
        O::Invalid
    );
    assert_eq!(l.state(NOW).unwrap()["observed"], 0);
}

#[test]
fn spends_the_upstream_budget_and_stops() {
    let db = Mem::new();
    let l = Ledger::open(&db).unwrap();
    assert!(l.take_upstream(2, NOW).unwrap());
    assert!(l.take_upstream(2, NOW).unwrap());
    assert!(!l.take_upstream(2, NOW).unwrap());
    assert!(
        l.take_upstream(2, NOW + 86_400_000).unwrap(),
        "a new day, a new budget"
    );
    let state = l.state(NOW).unwrap();
    assert_eq!(state["counters"]["upstream_budget_exhausted"], 1);
    assert_eq!(state["today"]["upstream_tiles"], 2);
}

#[test]
fn retries_a_failed_build_with_backoff_then_buries_it() {
    let db = Mem::new();
    let l = Ledger::open(&db).unwrap();
    assert_eq!(demand(&l, &caps(), "6/5/5", "8/20/20", "a"), O::Recorded);
    let mut now = NOW;
    for attempt in 1..=4 {
        let claim = l
            .claim(600.0, now, &format!("lease-{attempt}"))
            .unwrap()
            .expect("claimable");
        assert_eq!((claim.cell.as_str(), claim.attempt), ("6/5/5", attempt));
        assert!(
            l.claim(600.0, now, "other").unwrap().is_none(),
            "not claimable while leased"
        );
        let failed = l.fail(&claim.lease, "6/5/5", "boom", false, now).unwrap();
        assert_eq!(failed, Some(if attempt < 4 { "pending" } else { "dead" }));
        if attempt < 4 {
            assert!(l.claim(600.0, now, "x").unwrap().is_none(), "backing off");
        }
        now += 4 * 3600 * 1000;
    }
    assert_eq!(l.state(now).unwrap()["dead"], 1);
    assert!(l.claim(600.0, now, "x").unwrap().is_none());
    assert_eq!(
        l.record("6/5/5", "8/20/21", "b", &caps(), now).unwrap(),
        O::Dead,
        "demand never revives a dead cell"
    );
    assert!(l.rearm("6/5/5", now).unwrap());
    assert!(
        !l.rearm("6/5/5", now).unwrap(),
        "only a dead cell can be rearmed"
    );
    assert_eq!(l.claim(600.0, now, "again").unwrap().unwrap().cell, "6/5/5");
}

#[test]
fn a_wrong_lease_cannot_fail_a_cell() {
    let db = Mem::new();
    let l = Ledger::open(&db).unwrap();
    demand(&l, &caps(), "6/5/6", "8/20/24", "a");
    let claim = l.claim(600.0, NOW, "good").unwrap().unwrap();
    assert_eq!(l.fail("bad", &claim.cell, "x", false, NOW).unwrap(), None);
    assert_eq!(l.fail("good", "6/9/9", "x", false, NOW).unwrap(), None);
    assert_eq!(
        l.fail("good", &claim.cell, "x", true, NOW).unwrap(),
        Some("dead"),
        "permanent"
    );
}

#[test]
fn a_lapsed_lease_goes_to_the_next_claimant() {
    let db = Mem::new();
    let l = Ledger::open(&db).unwrap();
    demand(&l, &caps(), "6/6/6", "8/24/24", "a");
    let one = l.claim(60.0, NOW, "one").unwrap().unwrap();
    assert!(
        l.claim(60.0, NOW + 61_000, "x").unwrap().is_none(),
        "lapsed, backing off"
    );
    let two = l
        .claim(60.0, NOW + 61_000 + 301_000, "two")
        .unwrap()
        .unwrap();
    assert_eq!(two.cell, "6/6/6");
    assert_ne!(two.lease, one.lease);
}

#[test]
fn lease_seconds_are_clamped() {
    let db = Mem::new();
    let l = Ledger::open(&db).unwrap();
    demand(&l, &caps(), "6/7/7", "8/28/28", "a");
    l.claim(1.0, NOW, "a").unwrap().unwrap();
    // 1 second is raised to 60: not lapsed after 30 s.
    assert!(l.claim(60.0, NOW + 30_000, "b").unwrap().is_none());
}

#[test]
fn complete_checks_before_publishing_and_is_idempotent() {
    let db = Mem::new();
    let l = Ledger::open(&db).unwrap();
    demand(&l, &caps(), "6/33/34", "8/132/136", "a");
    let claim = l.claim(600.0, NOW, "lease1").unwrap().unwrap();
    let input = |lease: &str, key: &str| CompleteInput {
        lease: lease.into(),
        cell: "6/33/34".into(),
        key: key.into(),
        build: "b1".into(),
        upstream_url: None,
    };
    let key = "tiles/regions/6-33-34-b1.pmtiles";
    assert_eq!(
        l.complete_begin(&CompleteInput {
            cell: "6/1/1".into(),
            ..input("x", key)
        })
        .unwrap(),
        Some(CompleteResult::err("unknown_cell"))
    );
    assert_eq!(
        l.complete_begin(&input("wrong", key)).unwrap(),
        Some(CompleteResult::err("lease_mismatch"))
    );
    assert_eq!(
        l.complete_begin(&input(&claim.lease, "tiles/regions/6-1-1-b1.pmtiles"))
            .unwrap(),
        Some(CompleteResult::err("bad_key"))
    );
    assert_eq!(
        l.complete_begin(&input(&claim.lease, key)).unwrap(),
        None,
        "go on and verify the archive"
    );

    let entry = RegionEntry {
        cell: "6/33/34".into(),
        key: key.into(),
        build: "b1".into(),
        bytes: 1234.0,
        maxzoom: 14,
        built: "2026-12-04T00:00:00.000Z".into(),
    };
    let next = next_manifest(
        &Manifest::empty(),
        &entry,
        Some("https://u.example/p.pmtiles"),
        "b1",
    );
    assert_eq!(next.version, 1);
    l.complete_commit(&entry, next.version).unwrap();
    assert_eq!(
        l.complete_begin(&input("any", key)).unwrap(),
        Some(CompleteResult::Ok {
            manifest_version: 1
        }),
        "idempotent for the same key"
    );
    let state = l.state(NOW).unwrap();
    assert_eq!(
        (
            state["done"].as_i64(),
            state["manifest_version"].as_i64(),
            state["stored_bytes"].as_i64()
        ),
        (Some(1), Some(1), Some(1234))
    );
    assert_eq!(
        l.record("6/33/34", "8/1/1", "z", &caps(), NOW).unwrap(),
        O::Known
    );
}

#[test]
fn next_manifest_replaces_sorts_and_keeps_the_upstream() {
    let mk = |cell: &str, build: &str| RegionEntry {
        cell: cell.into(),
        key: format!("tiles/regions/{}-{build}.pmtiles", cell.replace('/', "-")),
        build: build.into(),
        bytes: 1.0,
        maxzoom: 14,
        built: "t".into(),
    };
    let mut base = Manifest::empty();
    base.version = 4;
    base.upstream = Some(("https://u/old".into(), "o".into()));
    base.regions = vec![mk("6/9/9", "a"), mk("6/10/1", "a")];
    let next = next_manifest(&base, &mk("6/9/9", "b"), None, "b");
    assert_eq!(next.version, 5);
    assert_eq!(next.upstream, base.upstream, "kept when none is given");
    assert_eq!(
        next.regions
            .iter()
            .map(|r| r.cell.as_str())
            .collect::<Vec<_>>(),
        vec!["6/10/1", "6/9/9"]
    );
    assert_eq!(next.regions[1].build, "b", "replaced");
    let next = next_manifest(
        &base,
        &mk("6/9/9", "b"),
        Some("https://u/new"),
        "0123456789abcdefXYZ",
    );
    assert_eq!(
        next.upstream,
        Some(("https://u/new".into(), "0123456789abcdef".into()))
    );
}

fn header(cell: &str) -> Header {
    let [w, s, e, n] = cell_bbox(parse_cell(cell).unwrap());
    Header {
        root_dir_offset: 0,
        root_dir_length: 0,
        json_metadata_offset: 0,
        json_metadata_length: 0,
        leaf_dirs_offset: 0,
        leaf_dirs_length: 0,
        tile_data_offset: 0,
        tile_data_length: 0,
        num_addressed_tiles: 5,
        num_tile_entries: 5,
        num_tile_contents: 5,
        clustered: true,
        internal_compression: Compression::Gzip,
        tile_compression: Compression::Gzip,
        tile_type: TileType::Mvt,
        min_zoom: 0,
        max_zoom: 14,
        min_lon: w,
        min_lat: s,
        max_lon: e,
        max_lat: n,
        center_zoom: 0,
        center_lon: 0.0,
        center_lat: 0.0,
        etag: None,
    }
}

#[test]
fn refuses_to_publish_an_archive_that_is_wrong() {
    let cell = "6/33/34";
    assert_eq!(
        verify_region_header(&header(cell), 99, cell)
            .unwrap()
            .maxzoom,
        14
    );
    let bad = |f: &dyn Fn(&mut Header)| {
        let mut h = header(cell);
        f(&mut h);
        verify_region_header(&h, 99, cell).unwrap_err()
    };
    assert_eq!(bad(&|h| h.tile_type = TileType::Png), "not_mvt");
    assert_eq!(bad(&|h| h.tile_compression = Compression::None), "not_gzip");
    assert_eq!(bad(&|h| h.max_zoom = 15), "bad_maxzoom");
    assert_eq!(bad(&|h| h.max_zoom = 11), "bad_maxzoom");
    assert_eq!(bad(&|h| h.max_lon += 2.0), "bounds_outside_cell");
    assert_eq!(bad(&|h| h.num_addressed_tiles = 0), "empty_archive");
}

#[test]
fn the_day_is_utc() {
    assert_eq!(day_of(0), "1970-01-01");
    assert_eq!(day_of(1_790_000_000_000), "2026-09-21");
    assert_eq!(day_of(86_399_999), "1970-01-01");
    assert_eq!(day_of(86_400_000), "1970-01-02");
    assert_eq!(day_of(951_782_400_000), "2000-02-29");
}

#[test]
fn old_observations_are_pruned_once_a_day() {
    let db = Mem::new();
    let l = Ledger::open(&db).unwrap();
    let c = Caps {
        min_tiles: 3,
        ..Caps::default()
    };
    l.record("6/8/8", "8/32/32", "a", &c, NOW).unwrap();
    assert_eq!(l.state(NOW).unwrap()["observed"], 1);
    // Eight days on, an unrelated demand prunes the stale observation.
    l.record("6/8/9", "8/32/36", "a", &c, NOW + 8 * 86_400_000)
        .unwrap();
    assert_eq!(
        l.state(NOW).unwrap()["observed"],
        1,
        "only the new one remains"
    );
}

#[test]
fn state_is_shaped_like_the_typescript_ledger() {
    let db = Mem::new();
    let l = Ledger::open(&db).unwrap();
    demand(&l, &caps(), "6/1/1", "8/4/4", "a");
    let s = l.state(NOW).unwrap();
    let keys: Vec<_> = s.as_object().unwrap().keys().cloned().collect();
    assert_eq!(
        keys,
        [
            "pending",
            "building",
            "observed",
            "done",
            "dead",
            "manifest_version",
            "stored_bytes",
            "counters",
            "today"
        ]
    );
    assert_eq!(s["pending"], 1);
    assert_eq!(s["counters"]["demand_recorded"], 1);
}
