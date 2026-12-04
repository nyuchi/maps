//! The demand ledger (mirrors `src/regions/ledger.ts`).
//!
//! One `SQLite` database that is at once the dedupe table for demand, the
//! enforcer of every cap, the builder's work queue (claim / complete / fail
//! with a lease) and, through the Worker, the only writer of the manifest.
//! The SQL is the TypeScript ledger's, statement for statement; the database
//! is reached through [`Db`], implemented by the Durable Object's SQL storage
//! in the Worker and by an in-memory `SQLite` in the tests.

use std::collections::HashMap;

use serde_json::{Map, Value, json};

use crate::grid::{REGION_MAXZOOM, cell_bbox, parse_cell};
use crate::manifest::{Manifest, RegionEntry, region_key_matches_cell};

/// A SQL value.
#[derive(Debug, Clone, PartialEq)]
pub enum Val {
    Null,
    Int(i64),
    Text(String),
}

impl From<i64> for Val {
    fn from(v: i64) -> Self {
        Self::Int(v)
    }
}

impl From<&str> for Val {
    fn from(v: &str) -> Self {
        Self::Text(v.to_string())
    }
}

impl From<&String> for Val {
    fn from(v: &String) -> Self {
        Self::Text(v.clone())
    }
}

/// One result row, by column name.
pub type Row = HashMap<String, Val>;

/// The database the ledger runs on.
pub trait Db {
    /// Run one statement (or, with no parameters, a script) and return its rows.
    ///
    /// # Errors
    /// The storage's message.
    fn exec(&self, sql: &str, params: &[Val]) -> Result<Vec<Row>, String>;
}

/// Limits on demand and upstream reads (`src/regions/config.ts`).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Caps {
    pub min_tiles: i64,
    pub ip_cells_per_day: i64,
    pub ip_hits_per_day: i64,
    pub new_cells_per_day: i64,
    pub max_pending: i64,
    pub upstream_per_day: i64,
}

impl Default for Caps {
    fn default() -> Self {
        Self {
            min_tiles: 3,
            ip_cells_per_day: 5,
            ip_hits_per_day: 300,
            new_cells_per_day: 40,
            max_pending: 100,
            upstream_per_day: 2000,
        }
    }
}

const MAX_ATTEMPTS: i64 = 4;
/// Seconds to wait before attempt n+1 after attempt n failed.
const BACKOFF: [i64; 3] = [300, 1800, 10_800];
const MAX_OBSERVED: i64 = 5000;
const MAX_LEASE_SECONDS: i64 = 6 * 3600;
const DAY_MS: i64 = 86_400_000;

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS cells(
  cell TEXT PRIMARY KEY, state TEXT NOT NULL,
  first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0, next_attempt INTEGER NOT NULL DEFAULT 0,
  lease TEXT, lease_until INTEGER NOT NULL DEFAULT 0, last_error TEXT,
  key TEXT, build TEXT, bytes INTEGER NOT NULL DEFAULT 0,
  maxzoom INTEGER NOT NULL DEFAULT 14, built TEXT);
CREATE INDEX IF NOT EXISTS cells_state ON cells(state);
CREATE TABLE IF NOT EXISTS tile_hits(
  cell TEXT NOT NULL, tile TEXT NOT NULL, PRIMARY KEY(cell, tile)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS client_day(
  day TEXT NOT NULL, client TEXT NOT NULL, hits INTEGER NOT NULL DEFAULT 0,
  cells INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(day, client)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS day_counters(
  day TEXT NOT NULL, name TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(day, name)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS totals(name TEXT PRIMARY KEY, n INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT NOT NULL);
";

/// The date (UTC, `YYYY-MM-DD`) of a time in milliseconds since the epoch.
#[must_use]
pub fn day_of(now_ms: i64) -> String {
    let days = now_ms.div_euclid(DAY_MS);
    // Howard Hinnant's civil-from-days.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    format!("{y:04}-{m:02}-{d:02}")
}

/// What recording demand did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RecordOutcome {
    Recorded,
    Duplicate,
    BelowThreshold,
    IpCapped,
    GlobalCapped,
    BacklogFull,
    Known,
    Dead,
    Invalid,
}

impl RecordOutcome {
    /// The name used in counters, logs and the wire.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Recorded => "recorded",
            Self::Duplicate => "duplicate",
            Self::BelowThreshold => "below_threshold",
            Self::IpCapped => "ip_capped",
            Self::GlobalCapped => "global_capped",
            Self::BacklogFull => "backlog_full",
            Self::Known => "known",
            Self::Dead => "dead",
            Self::Invalid => "invalid",
        }
    }

    /// Parse the wire name.
    #[must_use]
    pub fn parse(s: &str) -> Option<Self> {
        Some(match s {
            "recorded" => Self::Recorded,
            "duplicate" => Self::Duplicate,
            "below_threshold" => Self::BelowThreshold,
            "ip_capped" => Self::IpCapped,
            "global_capped" => Self::GlobalCapped,
            "backlog_full" => Self::BacklogFull,
            "known" => Self::Known,
            "dead" => Self::Dead,
            "invalid" => Self::Invalid,
            _ => return None,
        })
    }
}

/// A unit of work handed to the builder.
#[derive(Debug, Clone, PartialEq)]
pub struct Claim {
    pub lease: String,
    pub cell: String,
    pub bbox: [f64; 4],
    pub maxzoom: u32,
    pub attempt: i64,
}

impl Claim {
    /// The JSON the builder receives (key order as the TypeScript ledger's).
    #[must_use]
    pub fn to_json(&self) -> Value {
        json!({
            "lease": self.lease,
            "cell": self.cell,
            "bbox": self.bbox.iter().map(|b| crate::json::num(*b)).collect::<Vec<_>>(),
            "maxzoom": self.maxzoom,
            "attempt": self.attempt,
        })
    }
}

/// What the builder reports back when an archive is uploaded.
#[derive(Debug, Clone)]
pub struct CompleteInput {
    pub lease: String,
    pub cell: String,
    pub key: String,
    pub build: String,
    pub upstream_url: Option<String>,
}

/// A verified region archive.
#[derive(Debug, Clone, Copy)]
pub struct Checked {
    pub bytes: u64,
    pub maxzoom: u32,
}

/// The ledger over a database.
pub struct Ledger<'a, D: Db> {
    db: &'a D,
}

fn int(row: &Row, col: &str) -> i64 {
    match row.get(col) {
        Some(Val::Int(n)) => *n,
        _ => 0,
    }
}

fn text(row: &Row, col: &str) -> Option<String> {
    match row.get(col) {
        Some(Val::Text(s)) => Some(s.clone()),
        _ => None,
    }
}

impl<'a, D: Db> Ledger<'a, D> {
    /// Open the ledger, creating its tables when needed.
    ///
    /// # Errors
    /// A storage error.
    pub fn open(db: &'a D) -> Result<Self, String> {
        db.exec(SCHEMA, &[])?;
        Ok(Self { db })
    }

    fn all(&self, q: &str, p: &[Val]) -> Result<Vec<Row>, String> {
        self.db.exec(q, p)
    }

    fn first(&self, q: &str, p: &[Val]) -> Result<Option<Row>, String> {
        Ok(self.all(q, p)?.into_iter().next())
    }

    fn count(&self, q: &str, p: &[Val]) -> Result<i64, String> {
        Ok(self.first(q, p)?.map_or(0, |r| int(&r, "n")))
    }

    fn run(&self, q: &str, p: &[Val]) -> Result<(), String> {
        self.db.exec(q, p).map(|_| ())
    }

    fn bump(&self, name: &str) -> Result<(), String> {
        self.run(
            "INSERT INTO totals(name, n) VALUES(?, 1)
       ON CONFLICT(name) DO UPDATE SET n = n + 1",
            &[name.into()],
        )
    }

    fn bump_day(&self, day: &str, name: &str) -> Result<(), String> {
        self.run(
            "INSERT INTO day_counters(day, name, n) VALUES(?, ?, 1)
       ON CONFLICT(day, name) DO UPDATE SET n = n + 1",
            &[day.into(), name.into()],
        )
    }

    fn meta(&self, k: &str) -> Result<Option<String>, String> {
        Ok(self
            .first("SELECT v FROM meta WHERE k = ?", &[k.into()])?
            .and_then(|r| text(&r, "v")))
    }

    fn set_meta(&self, k: &str, v: &str) -> Result<(), String> {
        self.run(
            "INSERT INTO meta(k, v) VALUES(?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v",
            &[k.into(), v.into()],
        )
    }

    fn manifest_version(&self) -> Result<i64, String> {
        Ok(self
            .meta("manifest_version")?
            .and_then(|s| s.parse().ok())
            .unwrap_or(0))
    }

    fn prune(&self, now: i64, day: &str) -> Result<(), String> {
        if self.meta("pruned")?.as_deref() == Some(day) {
            return Ok(());
        }
        self.set_meta("pruned", day)?;
        let old = day_of(now - 8 * DAY_MS);
        self.run(
            "DELETE FROM client_day WHERE day < ?",
            &[old.as_str().into()],
        )?;
        self.run(
            "DELETE FROM day_counters WHERE day < ?",
            &[old.as_str().into()],
        )?;
        let cutoff = now - 7 * DAY_MS;
        self.run(
            "DELETE FROM tile_hits WHERE cell IN
         (SELECT cell FROM cells WHERE state = 'observed' AND last_seen < ?)",
            &[cutoff.into()],
        )?;
        self.run(
            "DELETE FROM cells WHERE state = 'observed' AND last_seen < ?",
            &[cutoff.into()],
        )
    }

    fn outcome(&self, o: RecordOutcome) -> Result<RecordOutcome, String> {
        self.bump(&format!("demand_{}", o.as_str()))?;
        Ok(o)
    }

    /// Record demand for one cell by one (hashed) client.
    ///
    /// # Errors
    /// A storage error.
    #[allow(clippy::too_many_lines)]
    pub fn record(
        &self,
        cell: &str,
        tile: &str,
        client: &str,
        caps: &Caps,
        now: i64,
    ) -> Result<RecordOutcome, String> {
        use RecordOutcome as O;
        let day = day_of(now);
        if parse_cell(cell).is_none() || tile.len() > 24 {
            return self.outcome(O::Invalid);
        }
        self.prune(now, &day)?;

        let client_row = self.first(
            "SELECT hits, cells FROM client_day WHERE day = ? AND client = ?",
            &[day.as_str().into(), client.into()],
        )?;
        let (hits, cells) = client_row
            .as_ref()
            .map_or((0, 0), |r| (int(r, "hits"), int(r, "cells")));
        if hits >= caps.ip_hits_per_day {
            return self.outcome(O::IpCapped);
        }
        self.run(
            "INSERT INTO client_day(day, client, hits, cells) VALUES(?, ?, 1, 0)
       ON CONFLICT(day, client) DO UPDATE SET hits = hits + 1",
            &[day.as_str().into(), client.into()],
        )?;

        let row = self.first("SELECT state FROM cells WHERE cell = ?", &[cell.into()])?;
        let state = row.as_ref().and_then(|r| text(r, "state"));
        match state.as_deref() {
            Some("done") => return self.outcome(O::Known),
            Some("dead") => return self.outcome(O::Dead),
            Some("pending" | "building") => return self.outcome(O::Duplicate),
            _ => {}
        }

        if row.is_none()
            && self.count(
                "SELECT COUNT(*) AS n FROM cells WHERE state = 'observed'",
                &[],
            )? >= MAX_OBSERVED
        {
            return self.outcome(O::GlobalCapped);
        }
        self.run(
            "INSERT INTO cells(cell, state, first_seen, last_seen) VALUES(?, 'observed', ?, ?)
       ON CONFLICT(cell) DO UPDATE SET last_seen = excluded.last_seen",
            &[cell.into(), now.into(), now.into()],
        )?;
        self.run(
            "INSERT OR IGNORE INTO tile_hits(cell, tile) VALUES(?, ?)",
            &[cell.into(), tile.into()],
        )?;
        let tiles = self.count(
            "SELECT COUNT(*) AS n FROM tile_hits WHERE cell = ?",
            &[cell.into()],
        )?;
        if tiles < caps.min_tiles {
            return self.outcome(O::BelowThreshold);
        }

        if cells >= caps.ip_cells_per_day {
            return self.outcome(O::IpCapped);
        }
        let fresh = self.count(
            "SELECT n FROM day_counters WHERE day = ? AND name = 'new_cells'",
            &[day.as_str().into()],
        )?;
        if fresh >= caps.new_cells_per_day {
            return self.outcome(O::GlobalCapped);
        }
        let open = self.count(
            "SELECT COUNT(*) AS n FROM cells WHERE state IN ('pending', 'building')",
            &[],
        )?;
        if open >= caps.max_pending {
            return self.outcome(O::BacklogFull);
        }

        self.run(
            "UPDATE cells SET state = 'pending', first_seen = ?, last_seen = ?, next_attempt = 0
       WHERE cell = ?",
            &[now.into(), now.into(), cell.into()],
        )?;
        self.run("DELETE FROM tile_hits WHERE cell = ?", &[cell.into()])?;
        self.run(
            "UPDATE client_day SET cells = cells + 1 WHERE day = ? AND client = ?",
            &[day.as_str().into(), client.into()],
        )?;
        self.bump_day(&day, "new_cells")?;
        self.outcome(O::Recorded)
    }

    /// True while the day's upstream-tile budget has room; spends one.
    ///
    /// # Errors
    /// A storage error.
    pub fn take_upstream(&self, cap: i64, now: i64) -> Result<bool, String> {
        let day = day_of(now);
        let used = self.count(
            "SELECT n FROM day_counters WHERE day = ? AND name = 'upstream_tiles'",
            &[day.as_str().into()],
        )?;
        if used >= cap {
            self.bump("upstream_budget_exhausted")?;
            return Ok(false);
        }
        self.bump_day(&day, "upstream_tiles")?;
        Ok(true)
    }

    fn expire(&self, cell: &str, attempts: i64, now: i64) -> Result<(), String> {
        if attempts >= MAX_ATTEMPTS {
            self.run(
                "UPDATE cells SET state = 'dead', lease = NULL, last_error = 'lease expired' WHERE cell = ?",
                &[cell.into()],
            )?;
            self.bump("cells_dead")
        } else {
            let idx = usize::try_from((attempts - 1).clamp(0, 2)).unwrap_or(0);
            let wait = BACKOFF[idx];
            self.run(
                "UPDATE cells SET state = 'pending', lease = NULL, next_attempt = ?, last_error = 'lease expired'
         WHERE cell = ?",
                &[(now + wait * 1000).into(), cell.into()],
            )
        }
    }

    /// Hand the oldest pending cell to the builder under a lease.
    ///
    /// # Errors
    /// A storage error.
    pub fn claim(
        &self,
        lease_seconds: f64,
        now: i64,
        lease: &str,
    ) -> Result<Option<Claim>, String> {
        #[allow(clippy::cast_possible_truncation)]
        let floored = if lease_seconds.is_finite() {
            lease_seconds.floor() as i64
        } else {
            0
        };
        let seconds = floored.clamp(60, MAX_LEASE_SECONDS);
        let lapsed = self.all(
            "SELECT cell, attempts FROM cells WHERE state = 'building' AND lease_until < ?",
            &[now.into()],
        )?;
        for l in lapsed {
            self.expire(
                &text(&l, "cell").unwrap_or_default(),
                int(&l, "attempts"),
                now,
            )?;
        }
        let Some(row) = self.first(
            "SELECT cell, attempts FROM cells
       WHERE state = 'pending' AND next_attempt <= ? ORDER BY first_seen LIMIT 1",
            &[now.into()],
        )?
        else {
            return Ok(None);
        };
        let cell = text(&row, "cell").unwrap_or_default();
        let attempts = int(&row, "attempts");
        self.run(
            "UPDATE cells SET state = 'building', lease = ?, lease_until = ?, attempts = attempts + 1
       WHERE cell = ?",
            &[lease.into(), (now + seconds * 1000).into(), (&cell).into()],
        )?;
        self.bump("claims")?;
        let bbox = parse_cell(&cell)
            .map(cell_bbox)
            .ok_or("claimed cell is not a grid cell")?;
        Ok(Some(Claim {
            lease: lease.to_string(),
            cell,
            bbox,
            maxzoom: REGION_MAXZOOM,
            attempt: attempts + 1,
        }))
    }

    /// The builder failed a cell. `Ok(None)` means the lease did not match.
    ///
    /// # Errors
    /// A storage error.
    pub fn fail(
        &self,
        lease: &str,
        cell: &str,
        error: &str,
        permanent: bool,
        now: i64,
    ) -> Result<Option<&'static str>, String> {
        let Some(row) = self.first(
            "SELECT attempts, lease, state FROM cells WHERE cell = ?",
            &[cell.into()],
        )?
        else {
            return Ok(None);
        };
        let attempts = int(&row, "attempts");
        if text(&row, "state").as_deref() != Some("building")
            || text(&row, "lease").as_deref() != Some(lease)
        {
            return Ok(None);
        }
        let error: String = error.chars().take(300).collect();
        if permanent || attempts >= MAX_ATTEMPTS {
            self.run(
                "UPDATE cells SET state = 'dead', lease = NULL, last_error = ? WHERE cell = ?",
                &[error.as_str().into(), cell.into()],
            )?;
            self.bump("cells_dead")?;
            return Ok(Some("dead"));
        }
        let idx = usize::try_from((attempts - 1).clamp(0, 2)).unwrap_or(0);
        let wait = BACKOFF[idx];
        self.run(
            "UPDATE cells SET state = 'pending', lease = NULL, next_attempt = ?, last_error = ?
       WHERE cell = ?",
            &[
                (now + wait * 1000).into(),
                error.as_str().into(),
                cell.into(),
            ],
        )?;
        self.bump("build_failures")?;
        Ok(Some("pending"))
    }

    /// Put a dead cell back in the queue (owner action).
    ///
    /// # Errors
    /// A storage error.
    pub fn rearm(&self, cell: &str, now: i64) -> Result<bool, String> {
        let row = self.first("SELECT state FROM cells WHERE cell = ?", &[cell.into()])?;
        if row.and_then(|r| text(&r, "state")).as_deref() != Some("dead") {
            return Ok(false);
        }
        self.run(
            "UPDATE cells SET state = 'pending', attempts = 0, next_attempt = 0, last_seen = ?, last_error = NULL
       WHERE cell = ?",
            &[now.into(), cell.into()],
        )?;
        Ok(true)
    }

    /// First half of `complete`: the checks that need only the database.
    /// `Ok(Some(result))` is a final answer (already done, or refused);
    /// `Ok(None)` means go on to verify the archive and publish.
    ///
    /// # Errors
    /// A storage error.
    pub fn complete_begin(&self, input: &CompleteInput) -> Result<Option<CompleteResult>, String> {
        let Some(row) = self.first(
            "SELECT state, lease, key FROM cells WHERE cell = ?",
            &[(&input.cell).into()],
        )?
        else {
            return Ok(Some(CompleteResult::err("unknown_cell")));
        };
        let state = text(&row, "state");
        if state.as_deref() == Some("done")
            && text(&row, "key").as_deref() == Some(input.key.as_str())
        {
            return Ok(Some(CompleteResult::Ok {
                manifest_version: self.manifest_version()?,
            }));
        }
        if state.as_deref() != Some("building")
            || text(&row, "lease").as_deref() != Some(input.lease.as_str())
        {
            return Ok(Some(CompleteResult::err("lease_mismatch")));
        }
        if !region_key_matches_cell(&input.key, &input.cell) {
            return Ok(Some(CompleteResult::err("bad_key")));
        }
        Ok(None)
    }

    /// Second half of `complete`: the manifest was published; record it.
    ///
    /// # Errors
    /// A storage error.
    pub fn complete_commit(
        &self,
        entry: &RegionEntry,
        manifest_version: u64,
    ) -> Result<(), String> {
        self.run(
            "UPDATE cells SET state = 'done', lease = NULL, key = ?, build = ?, bytes = ?, maxzoom = ?,
         built = ?, last_error = NULL WHERE cell = ?",
            &[
                (&entry.key).into(),
                (&entry.build).into(),
                #[allow(clippy::cast_possible_truncation)]
                (entry.bytes as i64).into(),
                i64::from(entry.maxzoom).into(),
                (&entry.built).into(),
                (&entry.cell).into(),
            ],
        )?;
        self.set_meta("manifest_version", &manifest_version.to_string())?;
        self.bump("builds_ok")
    }

    /// The ledger's state, as reported to the operator.
    ///
    /// # Errors
    /// A storage error.
    pub fn state(&self, now: i64) -> Result<Value, String> {
        let mut by_state: HashMap<String, i64> = HashMap::new();
        for r in self.all("SELECT state, COUNT(*) AS n FROM cells GROUP BY state", &[])? {
            by_state.insert(text(&r, "state").unwrap_or_default(), int(&r, "n"));
        }
        let mut counters = Map::new();
        for r in self.all("SELECT name, n FROM totals", &[])? {
            counters.insert(text(&r, "name").unwrap_or_default(), int(&r, "n").into());
        }
        let day = day_of(now);
        let today = |name: &str| {
            self.count(
                "SELECT n FROM day_counters WHERE day = ? AND name = ?",
                &[day.as_str().into(), name.into()],
            )
        };
        let get = |k: &str| by_state.get(k).copied().unwrap_or(0);
        Ok(json!({
            "pending": get("pending"),
            "building": get("building"),
            "observed": get("observed"),
            "done": get("done"),
            "dead": get("dead"),
            "manifest_version": self.manifest_version()?,
            "stored_bytes": self.count("SELECT COALESCE(SUM(bytes), 0) AS n FROM cells WHERE state = 'done'", &[])?,
            "counters": Value::Object(counters),
            "today": { "new_cells": today("new_cells")?, "upstream_tiles": today("upstream_tiles")? },
        }))
    }
}

/// The answer to `complete`.
#[derive(Debug, Clone, PartialEq)]
pub enum CompleteResult {
    Ok { manifest_version: i64 },
    Err { error: String },
}

impl CompleteResult {
    /// A refusal.
    #[must_use]
    pub fn err(error: &str) -> Self {
        Self::Err {
            error: error.to_string(),
        }
    }

    /// The JSON the builder receives.
    #[must_use]
    pub fn to_json(&self) -> Value {
        match self {
            Self::Ok { manifest_version } => {
                json!({"ok": true, "manifest_version": manifest_version})
            }
            Self::Err { error } => json!({"ok": false, "error": error}),
        }
    }
}

/// Verify a region archive's header against its cell (the ledger's
/// `verifyArchive`, minus the I/O): the caller supplies the header and the
/// object size.
///
/// # Errors
/// The refusal's name, as the builder sees it.
pub fn verify_region_header(
    h: &crate::pmtiles::Header,
    size: u64,
    cell: &str,
) -> Result<Checked, String> {
    use crate::pmtiles::{Compression, TileType};
    if h.tile_type != TileType::Mvt {
        return Err("not_mvt".into());
    }
    if h.tile_compression != Compression::Gzip {
        return Err("not_gzip".into());
    }
    if u32::from(h.max_zoom) > REGION_MAXZOOM || h.max_zoom < 12 {
        return Err("bad_maxzoom".into());
    }
    let [w, s, e, n] = cell_bbox(parse_cell(cell).ok_or("bad_cell")?);
    let m = 0.5;
    if h.min_lon < w - m || h.max_lon > e + m || h.min_lat < s - m || h.max_lat > n + m {
        return Err("bounds_outside_cell".into());
    }
    if h.num_addressed_tiles < 1 {
        return Err("empty_archive".into());
    }
    Ok(Checked {
        bytes: size,
        maxzoom: u32::from(h.max_zoom),
    })
}

/// The next manifest after a region is published.
#[must_use]
pub fn next_manifest(
    base: &Manifest,
    entry: &RegionEntry,
    upstream_url: Option<&str>,
    build: &str,
) -> Manifest {
    let mut regions: Vec<RegionEntry> = base
        .regions
        .iter()
        .filter(|r| r.cell != entry.cell)
        .cloned()
        .collect();
    regions.push(entry.clone());
    regions.sort_by(|a, b| a.cell.cmp(&b.cell));
    let mut next = Manifest {
        version: base.version + 1,
        updated: entry.built.clone(),
        upstream: base.upstream.clone(),
        primary: base.primary.clone(),
        regions,
    };
    if let Some(url) = upstream_url {
        next.upstream = Some((url.to_string(), build.chars().take(16).collect()));
    }
    next
}
