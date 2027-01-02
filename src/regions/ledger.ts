import { DurableObject } from "cloudflare:workers";
import { Compression, TileType } from "pmtiles";
import { openArchiveUncached } from "../archive";
import type { Env } from "../types";
import { manifestKey, type Caps } from "./config";
import { REGION_MAXZOOM, cellBbox, parseCell } from "./grid";
import {
  parseManifest,
  regionKeyMatchesCell,
  type Manifest,
  type RegionEntry,
} from "./manifest";

/**
 * The demand ledger: one SQLite-backed Durable Object that is at once the
 * dedupe table for demand, the enforcer of every cap, the builder's work
 * queue (claim / complete / fail with a lease) and the only writer of the
 * manifest. All calls are RPC methods. Everything synchronous in a method
 * runs without interleaving; the one method that does I/O between reads and
 * writes (complete) holds the object with blockConcurrencyWhile.
 */

export type RecordOutcome =
  | "recorded"
  | "duplicate"
  | "below_threshold"
  | "ip_capped"
  | "global_capped"
  | "backlog_full"
  | "known"
  | "dead"
  | "invalid";

export interface RecordInput {
  cell: string;
  /** "z/x/y" of the requested tile. */
  tile: string;
  /** Opaque, already hashed client id (never a raw address). */
  client: string;
  now?: number;
}

export interface Claim {
  lease: string;
  cell: string;
  bbox: [number, number, number, number];
  maxzoom: number;
  attempt: number;
}

export interface CompleteInput {
  lease: string;
  cell: string;
  key: string;
  build: string;
  upstream_url?: string;
  now?: number;
}

export type CompleteResult =
  { ok: true; manifest_version: number } | { ok: false; error: string };

/** A stored region that is due a newer build. It stays live meanwhile. */
export interface RefreshClaim {
  lease: string;
  cell: string;
  attempt: number;
  /** What the map serves for the cell now. */
  live: { key: string; build: string; bytes: number };
}

export interface LedgerState {
  pending: number;
  building: number;
  observed: number;
  done: number;
  dead: number;
  manifest_version: number;
  stored_bytes: number;
  counters: Record<string, number>;
  today: { new_cells: number; upstream_tiles: number };
}

/** One cell, as far as the build queue is concerned. */
export interface CellStatus {
  cell: string;
  state: string;
  attempts: number;
  last_error: string | null;
}

const MAX_ATTEMPTS = 4;
/** Seconds to wait before attempt n+1 after attempt n failed. */
const BACKOFF = [300, 1800, 10800];
const MAX_OBSERVED = 5000;
const MAX_LEASE_SECONDS = 6 * 3600;
const DAY_MS = 86_400_000;

const dayOf = (now: number): string => new Date(now).toISOString().slice(0, 10);

type Row = Record<string, SqlStorageValue>;

export class DemandLedger extends DurableObject<Env> {
  private readonly sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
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
      CREATE TABLE IF NOT EXISTS region_refresh(
        cell TEXT PRIMARY KEY, target TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0, next_attempt INTEGER NOT NULL DEFAULT 0,
        lease TEXT, lease_until INTEGER NOT NULL DEFAULT 0, last_error TEXT);
      CREATE TABLE IF NOT EXISTS region_replaced(
        key TEXT PRIMARY KEY, cell TEXT NOT NULL, build TEXT NOT NULL,
        bytes INTEGER NOT NULL, maxzoom INTEGER NOT NULL, built TEXT NOT NULL,
        replaced INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS totals(name TEXT PRIMARY KEY, n INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT NOT NULL);
    `);
  }

  // ---- helpers -----------------------------------------------------------

  private all<T extends Row>(q: string, ...b: SqlStorageValue[]): T[] {
    return this.sql.exec<T>(q, ...b).toArray();
  }

  private first<T extends Row>(q: string, ...b: SqlStorageValue[]): T | null {
    return this.all<T>(q, ...b)[0] ?? null;
  }

  private count(q: string, ...b: SqlStorageValue[]): number {
    return Number(this.first<{ n: number }>(q, ...b)?.n ?? 0);
  }

  private bump(name: string): void {
    this.sql.exec(
      `INSERT INTO totals(name, n) VALUES(?, 1)
       ON CONFLICT(name) DO UPDATE SET n = n + 1`,
      name,
    );
  }

  private bumpDay(day: string, name: string): void {
    this.sql.exec(
      `INSERT INTO day_counters(day, name, n) VALUES(?, ?, 1)
       ON CONFLICT(day, name) DO UPDATE SET n = n + 1`,
      day,
      name,
    );
  }

  private meta(k: string): string | null {
    return (
      this.first<{ v: string }>(`SELECT v FROM meta WHERE k = ?`, k)?.v ?? null
    );
  }

  private setMeta(k: string, v: string): void {
    this.sql.exec(
      `INSERT INTO meta(k, v) VALUES(?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v`,
      k,
      v,
    );
  }

  private prune(now: number, day: string): void {
    if (this.meta("pruned") === day) return;
    this.setMeta("pruned", day);
    const old = dayOf(now - 8 * DAY_MS);
    this.sql.exec(`DELETE FROM client_day WHERE day < ?`, old);
    this.sql.exec(`DELETE FROM day_counters WHERE day < ?`, old);
    const cutoff = now - 7 * DAY_MS;
    this.sql.exec(
      `DELETE FROM tile_hits WHERE cell IN
         (SELECT cell FROM cells WHERE state = 'observed' AND last_seen < ?)`,
      cutoff,
    );
    this.sql.exec(
      `DELETE FROM cells WHERE state = 'observed' AND last_seen < ?`,
      cutoff,
    );
  }

  private outcome(o: RecordOutcome): RecordOutcome {
    this.bump(`demand_${o}`);
    return o;
  }

  // ---- demand ------------------------------------------------------------

  record(input: RecordInput, caps: Caps): RecordOutcome {
    const now = input.now ?? Date.now();
    const day = dayOf(now);
    if (!parseCell(input.cell) || input.tile.length > 24) {
      return this.outcome("invalid");
    }
    this.prune(now, day);

    const client = this.first<{ hits: number; cells: number }>(
      `SELECT hits, cells FROM client_day WHERE day = ? AND client = ?`,
      day,
      input.client,
    );
    if ((client?.hits ?? 0) >= caps.ipHitsPerDay)
      return this.outcome("ip_capped");
    this.sql.exec(
      `INSERT INTO client_day(day, client, hits, cells) VALUES(?, ?, 1, 0)
       ON CONFLICT(day, client) DO UPDATE SET hits = hits + 1`,
      day,
      input.client,
    );

    const row = this.first<{ state: string }>(
      `SELECT state FROM cells WHERE cell = ?`,
      input.cell,
    );
    if (row?.state === "done") return this.outcome("known");
    if (row?.state === "dead") return this.outcome("dead");
    if (row?.state === "pending" || row?.state === "building") {
      return this.outcome("duplicate");
    }

    if (
      !row &&
      this.count(`SELECT COUNT(*) AS n FROM cells WHERE state = 'observed'`) >=
        MAX_OBSERVED
    ) {
      return this.outcome("global_capped");
    }
    this.sql.exec(
      `INSERT INTO cells(cell, state, first_seen, last_seen) VALUES(?, 'observed', ?, ?)
       ON CONFLICT(cell) DO UPDATE SET last_seen = excluded.last_seen`,
      input.cell,
      now,
      now,
    );
    this.sql.exec(
      `INSERT OR IGNORE INTO tile_hits(cell, tile) VALUES(?, ?)`,
      input.cell,
      input.tile,
    );
    const tiles = this.count(
      `SELECT COUNT(*) AS n FROM tile_hits WHERE cell = ?`,
      input.cell,
    );
    if (tiles < caps.minTiles) return this.outcome("below_threshold");

    const cells = client?.cells ?? 0;
    if (cells >= caps.ipCellsPerDay) return this.outcome("ip_capped");
    const fresh = this.count(
      `SELECT n FROM day_counters WHERE day = ? AND name = 'new_cells'`,
      day,
    );
    if (fresh >= caps.newCellsPerDay) return this.outcome("global_capped");
    const open = this.count(
      `SELECT COUNT(*) AS n FROM cells WHERE state IN ('pending', 'building')`,
    );
    if (open >= caps.maxPending) return this.outcome("backlog_full");

    this.sql.exec(
      `UPDATE cells SET state = 'pending', first_seen = ?, last_seen = ?, next_attempt = 0
       WHERE cell = ?`,
      now,
      now,
      input.cell,
    );
    this.sql.exec(`DELETE FROM tile_hits WHERE cell = ?`, input.cell);
    this.sql.exec(
      `UPDATE client_day SET cells = cells + 1 WHERE day = ? AND client = ?`,
      day,
      input.client,
    );
    this.bumpDay(day, "new_cells");
    return this.outcome("recorded");
  }

  /** True while the day's upstream-tile budget has room; spends one. */
  takeUpstream(cap: number, now: number = Date.now()): boolean {
    const day = dayOf(now);
    const used = this.count(
      `SELECT n FROM day_counters WHERE day = ? AND name = 'upstream_tiles'`,
      day,
    );
    if (used >= cap) {
      this.bump("upstream_budget_exhausted");
      return false;
    }
    this.bumpDay(day, "upstream_tiles");
    return true;
  }

  // ---- the builder's work queue -------------------------------------------

  private expire(cell: string, attempts: number, now: number): void {
    if (attempts >= MAX_ATTEMPTS) {
      this.sql.exec(
        `UPDATE cells SET state = 'dead', lease = NULL, last_error = 'lease expired' WHERE cell = ?`,
        cell,
      );
      this.bump("cells_dead");
    } else {
      const wait = BACKOFF[Math.min(attempts - 1, BACKOFF.length - 1)] ?? 300;
      this.sql.exec(
        `UPDATE cells SET state = 'pending', lease = NULL, next_attempt = ?, last_error = 'lease expired'
         WHERE cell = ?`,
        now + wait * 1000,
        cell,
      );
    }
  }

  claim(leaseSeconds: number, now: number = Date.now()): Claim | null {
    const seconds = Math.min(
      Math.max(Math.floor(leaseSeconds) || 0, 60),
      MAX_LEASE_SECONDS,
    );
    for (const lapsed of this.all<{ cell: string; attempts: number }>(
      `SELECT cell, attempts FROM cells WHERE state = 'building' AND lease_until < ?`,
      now,
    )) {
      this.expire(lapsed.cell, lapsed.attempts, now);
    }
    const row = this.first<{ cell: string; attempts: number }>(
      `SELECT cell, attempts FROM cells
       WHERE state = 'pending' AND next_attempt <= ? ORDER BY first_seen LIMIT 1`,
      now,
    );
    if (!row) return null;
    const lease = crypto.randomUUID();
    this.sql.exec(
      `UPDATE cells SET state = 'building', lease = ?, lease_until = ?, attempts = attempts + 1
       WHERE cell = ?`,
      lease,
      now + seconds * 1000,
      row.cell,
    );
    this.bump("claims");
    const cell = parseCell(row.cell)!;
    return {
      lease,
      cell: row.cell,
      bbox: cellBbox(cell),
      maxzoom: REGION_MAXZOOM,
      attempt: row.attempts + 1,
    };
  }

  fail(
    input: { lease: string; cell: string; error: string; permanent?: boolean },
    now: number = Date.now(),
  ): { ok: boolean; state?: string } {
    const row = this.first<{
      attempts: number;
      lease: string | null;
      state: string;
    }>(`SELECT attempts, lease, state FROM cells WHERE cell = ?`, input.cell);
    if (!row || row.state !== "building" || row.lease !== input.lease) {
      return { ok: false };
    }
    const error = input.error.slice(0, 300);
    if (input.permanent || row.attempts >= MAX_ATTEMPTS) {
      this.sql.exec(
        `UPDATE cells SET state = 'dead', lease = NULL, last_error = ? WHERE cell = ?`,
        error,
        input.cell,
      );
      this.bump("cells_dead");
      return { ok: true, state: "dead" };
    }
    const wait = BACKOFF[Math.min(row.attempts - 1, BACKOFF.length - 1)] ?? 300;
    this.sql.exec(
      `UPDATE cells SET state = 'pending', lease = NULL, next_attempt = ?, last_error = ?
       WHERE cell = ?`,
      now + wait * 1000,
      error,
      input.cell,
    );
    this.bump("build_failures");
    return { ok: true, state: "pending" };
  }

  /** Where one cell stands; null when it was never asked for. */
  cellStatus(cell: string): CellStatus | null {
    return this.first<Row & CellStatus>(
      `SELECT cell, state, attempts, last_error FROM cells WHERE cell = ?`,
      cell,
    );
  }

  /** The cells that no build will take again until they are rearmed. */
  deadCells(limit = 100): CellStatus[] {
    return this.all<Row & CellStatus>(
      `SELECT cell, state, attempts, last_error FROM cells
       WHERE state = 'dead' ORDER BY cell LIMIT ?`,
      limit,
    );
  }

  /** Put a dead cell back in the queue (owner action). */
  rearm(cell: string, now: number = Date.now()): boolean {
    const row = this.first<{ state: string }>(
      `SELECT state FROM cells WHERE cell = ?`,
      cell,
    );
    if (row?.state !== "dead") return false;
    this.sql.exec(
      `UPDATE cells SET state = 'pending', attempts = 0, next_attempt = 0, last_seen = ?, last_error = NULL
       WHERE cell = ?`,
      now,
      cell,
    );
    return true;
  }

  /**
   * Verify the uploaded archive through R2, then publish it: one new manifest
   * version, written under conditions so a manual edit is never overwritten.
   * Idempotent for a cell already done with the same key.
   */
  async complete(input: CompleteInput): Promise<CompleteResult> {
    return this.ctx.blockConcurrencyWhile(() => this.completeLocked(input));
  }

  private async completeLocked(input: CompleteInput): Promise<CompleteResult> {
    const now = input.now ?? Date.now();
    const row = this.first<{
      state: string;
      lease: string | null;
      key: string | null;
    }>(`SELECT state, lease, key FROM cells WHERE cell = ?`, input.cell);
    if (!row) return { ok: false, error: "unknown_cell" };
    if (row.state === "done" && row.key === input.key) {
      return {
        ok: true,
        manifest_version: Number(this.meta("manifest_version") ?? 0),
      };
    }
    if (row.state !== "building" || row.lease !== input.lease) {
      return { ok: false, error: "lease_mismatch" };
    }
    if (!regionKeyMatchesCell(input.key, input.cell)) {
      return { ok: false, error: "bad_key" };
    }

    const checked = await this.verifyArchive(input.key, input.cell);
    if (!checked.ok) return checked;

    const entry: RegionEntry = {
      cell: input.cell,
      key: input.key,
      build: input.build.slice(0, 16),
      bytes: checked.bytes,
      maxzoom: checked.maxzoom,
      built: new Date(now).toISOString(),
    };
    const published = await this.publishEntry(entry, now, input.upstream_url);
    if (!published.ok) return published;
    this.markDone(entry, published.manifest_version);
    this.bump("builds_ok");
    return published;
  }

  /**
   * Write one cell's entry into a new version of the manifest, under a
   * condition, so a manual edit is never overwritten.
   */
  private async publishEntry(
    entry: RegionEntry,
    now: number,
    upstreamUrl?: string,
  ): Promise<CompleteResult> {
    const bucket = this.env.MAPS_BUCKET;
    const mKey = manifestKey(this.env);
    const existing = await bucket.get(mKey);
    let base: Manifest = { version: 0, grid_zoom: 6, updated: "", regions: [] };
    let onlyIf: R2Conditional = { etagDoesNotMatch: "*" };
    if (existing) {
      const parsed = parseManifest(
        new TextDecoder().decode(
          await (existing as R2ObjectBody).arrayBuffer(),
        ),
      );
      if (!parsed) return { ok: false, error: "manifest_invalid" };
      base = parsed;
      onlyIf = { etagMatches: existing.etag };
    }
    const next: Manifest = {
      ...base,
      version: base.version + 1,
      updated: new Date(now).toISOString(),
      regions: [
        ...base.regions.filter((r) => r.cell !== entry.cell),
        entry,
      ].sort((a, b) => a.cell.localeCompare(b.cell)),
    };
    if (upstreamUrl) {
      next.upstream = { url: upstreamUrl, build: entry.build };
    }
    const put = await bucket.put(mKey, JSON.stringify(next, null, 2), {
      httpMetadata: { contentType: "application/json" },
      onlyIf,
    });
    if (!put) return { ok: false, error: "manifest_conflict" };

    return { ok: true, manifest_version: next.version };
  }

  private markDone(entry: RegionEntry, manifestVersion: number): void {
    this.sql.exec(
      `UPDATE cells SET state = 'done', lease = NULL, key = ?, build = ?, bytes = ?, maxzoom = ?,
         built = ?, last_error = NULL WHERE cell = ?`,
      entry.key,
      entry.build,
      entry.bytes,
      entry.maxzoom,
      entry.built,
      entry.cell,
    );
    this.setMeta("manifest_version", String(manifestVersion));
  }

  private async verifyArchive(
    key: string,
    cell: string,
  ): Promise<
    { ok: true; bytes: number; maxzoom: number } | { ok: false; error: string }
  > {
    try {
      const head = await this.env.MAPS_BUCKET.head(key);
      if (!head) return { ok: false, error: "archive_missing" };
      const h = await openArchiveUncached(this.env, key).getHeader();
      if (h.tileType !== TileType.Mvt) return { ok: false, error: "not_mvt" };
      if (h.tileCompression !== Compression.Gzip) {
        return { ok: false, error: "not_gzip" };
      }
      if (h.maxZoom > REGION_MAXZOOM || h.maxZoom < 12) {
        return { ok: false, error: "bad_maxzoom" };
      }
      const [w, s, e, n] = cellBbox(parseCell(cell)!);
      const m = 0.5;
      if (
        h.minLon < w - m ||
        h.maxLon > e + m ||
        h.minLat < s - m ||
        h.maxLat > n + m
      ) {
        return { ok: false, error: "bounds_outside_cell" };
      }
      if (h.numAddressedTiles < 1) return { ok: false, error: "empty_archive" };
      return { ok: true, bytes: head.size, maxzoom: h.maxZoom };
    } catch (err) {
      return {
        ok: false,
        error: `unreadable_archive: ${String(err).slice(0, 120)}`,
      };
    }
  }

  // ---- refreshing stored regions --------------------------------------------

  // A stored region stays "done", and the map keeps serving it, all through a
  // refresh: the work is tracked in tables of its own, so it cannot queue,
  // kill or hold up a cell somebody is waiting for.

  /**
   * The next stored region older than `target`, the build the main archive is
   * on; null when there is none to do now. A region that failed MAX_ATTEMPTS
   * times waits for the next target.
   */
  claimRefresh(
    target: string,
    leaseSeconds: number,
    now: number = Date.now(),
  ): RefreshClaim | null {
    if (!/^\d{8}$/.test(target)) return null;
    const row = this.first<{
      cell: string;
      key: string;
      build: string;
      bytes: number;
      attempts: number;
    }>(
      `SELECT c.cell, c.key, c.build, c.bytes,
         CASE WHEN r.target = ?1 THEN r.attempts ELSE 0 END AS attempts
       FROM cells c LEFT JOIN region_refresh r ON r.cell = c.cell
       WHERE c.state = 'done' AND c.key IS NOT NULL AND c.build < ?1
         AND (r.cell IS NULL OR (r.lease_until < ?2 AND
           (r.target < ?1 OR (r.target = ?1 AND r.attempts < ?3 AND r.next_attempt <= ?2))))
       ORDER BY c.build, c.cell LIMIT 1`,
      target,
      now,
      MAX_ATTEMPTS,
    );
    if (!row) return null;
    const lease = crypto.randomUUID();
    const seconds = Math.min(
      Math.max(Math.floor(leaseSeconds) || 0, 60),
      MAX_LEASE_SECONDS,
    );
    this.sql.exec(
      `INSERT INTO region_refresh(cell, target, attempts, next_attempt, lease, lease_until)
       VALUES(?1, ?2, ?3, 0, ?4, ?5)
       ON CONFLICT(cell) DO UPDATE SET target = ?2, attempts = ?3, next_attempt = 0,
         lease = ?4, lease_until = ?5, last_error = NULL`,
      row.cell,
      target,
      row.attempts + 1,
      lease,
      now + seconds * 1000,
    );
    this.bump("refresh_claims");
    return {
      lease,
      cell: row.cell,
      attempt: row.attempts + 1,
      live: { key: row.key, build: row.build, bytes: row.bytes },
    };
  }

  /**
   * Put a region's new archive in the manifest, in place of the one it has.
   * The old one is kept, for revertRefresh and for copies of the manifest that
   * still name it, until it is dropped (replacedBefore). Idempotent.
   */
  async completeRefresh(input: CompleteInput): Promise<CompleteResult> {
    return this.ctx.blockConcurrencyWhile(async () => {
      const now = input.now ?? Date.now();
      const old = this.entryOf(input.cell);
      if (!old) return { ok: false, error: "unknown_cell" };
      if (old.key === input.key) {
        return {
          ok: true,
          manifest_version: Number(this.meta("manifest_version") ?? 0),
        };
      }
      if (!this.holdsRefresh(input.cell, input.lease)) {
        return { ok: false, error: "lease_mismatch" };
      }
      if (!regionKeyMatchesCell(input.key, input.cell)) {
        return { ok: false, error: "bad_key" };
      }
      const checked = await this.verifyArchive(input.key, input.cell);
      if (!checked.ok) return checked;
      const entry: RegionEntry = {
        cell: input.cell,
        key: input.key,
        build: input.build.slice(0, 16),
        bytes: checked.bytes,
        maxzoom: checked.maxzoom,
        built: new Date(now).toISOString(),
      };
      const published = await this.publishEntry(entry, now, input.upstream_url);
      if (!published.ok) return published;
      this.markDone(entry, published.manifest_version);
      this.setReplaced(old, now);
      this.sql.exec(`DELETE FROM region_replaced WHERE key = ?`, entry.key);
      this.sql.exec(
        `UPDATE region_refresh SET lease = NULL, lease_until = 0 WHERE cell = ?`,
        entry.cell,
      );
      this.bump("refreshes_ok");
      return published;
    });
  }

  /**
   * A refresh did not work out: try again later, or with `gaveUp` wait for
   * the next build. The map still serves the old archive. `key` is the archive
   * the attempt may have written, kept on the list of files to drop.
   */
  failRefresh(
    input: {
      lease: string;
      cell: string;
      key: string;
      build: string;
      error: string;
      permanent?: boolean;
    },
    now: number = Date.now(),
  ): { ok: boolean; gaveUp?: boolean } {
    const row = this.first<{ attempts: number }>(
      `SELECT attempts FROM region_refresh WHERE cell = ? AND lease = ?`,
      input.cell,
      input.lease,
    );
    if (!row) return { ok: false };
    const attempts = input.permanent ? MAX_ATTEMPTS : row.attempts;
    const wait = BACKOFF[Math.min(attempts - 1, BACKOFF.length - 1)] ?? 300;
    this.sql.exec(
      `UPDATE region_refresh SET lease = NULL, lease_until = 0, attempts = ?,
         next_attempt = ?, last_error = ? WHERE cell = ?`,
      attempts,
      now + wait * 1000,
      input.error.slice(0, 300),
      input.cell,
    );
    if (
      regionKeyMatchesCell(input.key, input.cell) &&
      this.entryOf(input.cell)?.key !== input.key
    ) {
      this.setReplaced(
        {
          cell: input.cell,
          key: input.key,
          build: input.build,
          bytes: 0,
          maxzoom: REGION_MAXZOOM,
          built: "",
        },
        now,
      );
    }
    this.bump("refresh_failures");
    return { ok: true, gaveUp: attempts >= MAX_ATTEMPTS };
  }

  /**
   * Point the manifest back at the archive `to`, which `from` replaced, and
   * leave the cell alone until the next build. Does nothing when the cell has
   * moved on since. Idempotent.
   */
  async revertRefresh(
    input: { cell: string; from: string; to: string; error: string },
    now: number = Date.now(),
  ): Promise<CompleteResult> {
    return this.ctx.blockConcurrencyWhile(async () => {
      const live = this.entryOf(input.cell);
      const version = Number(this.meta("manifest_version") ?? 0);
      if (!live) return { ok: false, error: "unknown_cell" };
      if (live.key !== input.from)
        return { ok: true, manifest_version: version };
      const back = this.first<Row & RegionEntry>(
        `SELECT cell, key, build, bytes, maxzoom, built FROM region_replaced
         WHERE key = ? AND cell = ?`,
        input.to,
        input.cell,
      );
      if (!back) return { ok: false, error: "nothing_to_go_back_to" };
      const published = await this.publishEntry(back, now);
      if (!published.ok) return published;
      this.markDone(back, published.manifest_version);
      this.sql.exec(`DELETE FROM region_replaced WHERE key = ?`, back.key);
      this.setReplaced(live, now);
      this.sql.exec(
        `UPDATE region_refresh SET attempts = ?, last_error = ? WHERE cell = ?`,
        MAX_ATTEMPTS,
        input.error.slice(0, 300),
        input.cell,
      );
      this.bump("refreshes_reverted");
      return published;
    });
  }

  /** Region archives the manifest stopped naming before `before` (ms). */
  replacedBefore(before: number): string[] {
    return this.all<{ key: string }>(
      `SELECT key FROM region_replaced WHERE replaced < ?
         AND key NOT IN (SELECT key FROM cells WHERE key IS NOT NULL)
       ORDER BY key LIMIT 500`,
      before,
    ).map((r) => r.key);
  }

  /** These archives are gone from the bucket. */
  forgetReplaced(keys: string[]): void {
    for (const key of keys) {
      this.sql.exec(`DELETE FROM region_replaced WHERE key = ?`, key);
    }
  }

  private holdsRefresh(cell: string, lease: string): boolean {
    return (
      this.first(
        `SELECT 1 AS n FROM region_refresh WHERE cell = ? AND lease = ?`,
        cell,
        lease,
      ) !== null
    );
  }

  /** What the manifest says about a stored cell. */
  private entryOf(cell: string): RegionEntry | null {
    return this.first<Row & RegionEntry>(
      `SELECT cell, key, build, bytes, maxzoom, built FROM cells
       WHERE cell = ? AND state = 'done' AND key IS NOT NULL`,
      cell,
    );
  }

  private setReplaced(old: RegionEntry, now: number): void {
    this.sql.exec(
      `INSERT OR REPLACE INTO region_replaced(key, cell, build, bytes, maxzoom, built, replaced)
       VALUES(?, ?, ?, ?, ?, ?, ?)`,
      old.key,
      old.cell,
      old.build,
      old.bytes,
      old.maxzoom,
      old.built,
      now,
    );
  }

  // ---- state -------------------------------------------------------------

  state(now: number = Date.now()): LedgerState {
    const byState: Record<string, number> = {};
    for (const r of this.all<{ state: string; n: number }>(
      `SELECT state, COUNT(*) AS n FROM cells GROUP BY state`,
    )) {
      byState[r.state] = Number(r.n);
    }
    const counters: Record<string, number> = {};
    for (const r of this.all<{ name: string; n: number }>(
      `SELECT name, n FROM totals`,
    )) {
      counters[r.name] = Number(r.n);
    }
    const day = dayOf(now);
    const today = (name: string): number =>
      this.count(
        `SELECT n FROM day_counters WHERE day = ? AND name = ?`,
        day,
        name,
      );
    return {
      pending: byState.pending ?? 0,
      building: byState.building ?? 0,
      observed: byState.observed ?? 0,
      done: byState.done ?? 0,
      dead: byState.dead ?? 0,
      manifest_version: Number(this.meta("manifest_version") ?? 0),
      stored_bytes: this.count(
        `SELECT COALESCE(SUM(bytes), 0) AS n FROM cells WHERE state = 'done'`,
      ),
      counters,
      today: {
        new_cells: today("new_cells"),
        upstream_tiles: today("upstream_tiles"),
      },
    };
  }
}
