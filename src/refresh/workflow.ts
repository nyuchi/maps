import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
} from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import regionsText from "../../scripts/extract-regions.geojson";
import { DEFAULT_TILES_KEY, openArchiveUncached } from "../archive";
import { fromVars, pointerKey } from "../current";
import { logEvent, manifestKey } from "../regions/config";
import { ledgerStub } from "../regions/demand";
import type { CompleteResult } from "../regions/ledger";
import { cellBbox, parseCell } from "../regions/grid";
import { parseManifest } from "../regions/manifest";
import { RearmRefused, cellToRearm, rearmCell } from "../regions/rearm";
import { STORAGE_ORIGIN, preloadPath } from "../storage/protocol";
import type { Env } from "../types";
import { bboxOf, bboxRing, cover, ringsOf, type Ring } from "./cover";
import { readTile } from "./extract";
import { HttpUpstream, R2Store } from "./io";
import { readHeader, tileId, type Header } from "./pmtiles";
import {
  ARCHIVE_PREFIX,
  BUILDS_URL,
  MAX_ZOOM,
  TMP_PREFIX,
  WORLD_ZOOM,
  buildUrl,
  cellSamples,
  checkArchive,
  nextPointer,
  pickBuild,
  rollbackPointer,
  sampleTiles,
  servesArchive,
  type PointerDoc,
  type Sample,
} from "./policy";
import {
  PointerChanged,
  publish,
  r2Pointer,
  type PointerStore,
} from "./publish";
import { refreshRegion, removeReplaced } from "./regions";
import { ExtractRefused, runExtract, type StepRunner } from "./run";

/**
 * One Workflow, two jobs (docs/tiles-refresh.md):
 *
 * - "refresh" (Mondays 03:40 UTC): cut Africa and South East Asia out of the
 *   newest Protomaps planet build into a new archive in R2, check it, switch
 *   tiles/current.json to it, check the live API serves it, and switch back
 *   on any failure.
 * - "regions" (when demand queues a cell, and every 30 minutes as a
 *   backstop): build the queued z6 cells the same way and publish each
 *   through the demand ledger, which writes tiles/regions.json. Then bring
 *   stored cells that are older than the main archive up to a new build, one
 *   at a time, each checked and switched back on its own (./regions.ts).
 *
 * Also "dry-run" (cut one small area to a temporary object, compare every
 * sample with the build, delete it, switch nothing), "rollback" (point back
 * at the previous archive) and "rearm" (retry a region that failed for good;
 * without a cell, list them). Start any of them from the dashboard or with
 * `wrangler workflows trigger nyuchi-maps-tiles '{"mode":"dry-run"}'`.
 */

export type Mode = "refresh" | "regions" | "dry-run" | "rollback" | "rearm";

export interface Params {
  mode?: Mode;
  /** Take this build (YYYYMMDD) instead of the newest. */
  build?: string;
  /** Refresh even when the live archive already has the newest build. */
  force?: boolean;
  /** rearm: the dead cell to retry ("6/50/31"). Without it, dead cells are listed. */
  cell?: string;
}

export const REFRESH_CRON = "40 3 * * MON";
export const REGIONS_CRON = "*/30 * * * *";

/** Region archives larger than this are refused (a land-heavy cell is ~100 MB). */
const MAX_REGION_BYTES = 1024 ** 3;
/** Smallest believable Africa + South East Asia archive. */
const MIN_REFRESH_BYTES = 4e9;
/** Cells built per regions run. */
const CELLS_PER_RUN = 3;
/** Where a dry run cuts: the z6 cell around Harare. */
const DRY_RUN_CELL = "6/37/35";

const STEP = {
  retries: {
    limit: 5,
    delay: "30 seconds" as const,
    backoff: "exponential" as const,
  },
  timeout: "15 minutes" as const,
};

const REGIONS = ringsOf(JSON.parse(regionsText));

const ringsOfCell = (cell: string): Ring[] => [
  bboxRing(cellBbox(parseCell(cell)!)),
];

const runId = (instanceId: string): string =>
  instanceId.replace(/[^A-Za-z0-9]/g, "").slice(0, 12) || "run";

export class TilesWorkflow extends WorkflowEntrypoint<Env, Params> {
  async run(
    event: WorkflowEvent<Params>,
    step: WorkflowStep,
  ): Promise<unknown> {
    const params = event.payload ?? {};
    const cron = (event as { schedule?: { cron?: string } }).schedule?.cron;
    const mode: Mode =
      params.mode ?? (cron === REGIONS_CRON ? "regions" : "refresh");
    const run = runId(event.instanceId);
    // step.do wants a serializable return type; every step here returns
    // plain JSON (or nothing), which run.ts keeps to. `step` is an RPC stub,
    // so its methods are called on it, never detached or bound.
    const steps = step as unknown as {
      do: (
        name: string,
        config: typeof STEP,
        fn: () => Promise<unknown>,
      ) => Promise<unknown>;
    };
    const doStep: StepRunner = (name, fn) =>
      steps.do(name, STEP, fn) as Promise<never>;
    try {
      const result =
        mode === "refresh"
          ? await this.refresh(doStep, step, run, params)
          : mode === "regions"
            ? await this.regions(doStep, run)
            : mode === "dry-run"
              ? await this.dryRun(doStep, run)
              : mode === "rearm"
                ? await this.rearm(doStep, run, params.cell)
                : await this.rollback(doStep);
      logEvent("maps.refresh", { mode, run, result: "ok", ...result });
      return result;
    } catch (err) {
      // One line Workers Observability can alert on.
      logEvent("maps.refresh", {
        mode,
        run,
        result: "failed",
        error: String(err).slice(0, 500),
      });
      throw err;
    }
  }

  private store(): R2Store {
    return new R2Store(this.env.MAPS_BUCKET);
  }

  /** The live-archive pointer in R2 (with its rollback fields). */
  private pointer(): PointerStore {
    const store = r2Pointer(this.env.MAPS_BUCKET, pointerKey(this.env));
    return {
      read: () => store.read(),
      // A changed pointer will not change back on a retry.
      write: async (doc, etag) => {
        try {
          await store.write(doc, etag);
        } catch (err) {
          if (err instanceof PointerChanged)
            throw new NonRetryableError(err.message);
          throw err;
        }
      },
    };
  }

  private readPointer() {
    return this.pointer().read();
  }

  private writePointer(doc: PointerDoc, etag: string | null): Promise<void> {
    return this.pointer().write(doc, etag);
  }

  /**
   * Cut `rings` out of `build` into `outKey`, with the whole world to zoom
   * `worldTo` when given; returns the new header.
   */
  private async extract(
    doStep: StepRunner,
    label: string,
    build: string,
    etag: string | null,
    rings: Ring[],
    tmp: string,
    outKey: string,
    opts: { maxBytes?: number; worldTo?: number } = {},
  ): Promise<Header> {
    const store = this.store();
    const up = new HttpUpstream(buildUrl(build), etag);
    const bounds = bboxOf(rings);
    const center: [number, number, number] = [
      (bounds[0] + bounds[2]) / 2,
      (bounds[1] + bounds[3]) / 2,
      Math.min(MAX_ZOOM, 4),
    ];
    try {
      const done = await runExtract(
        doStep,
        { up, store },
        {
          label,
          tmp,
          outKey,
          info: { minZoom: 0, maxZoom: MAX_ZOOM, bounds, center },
        },
        async () => cover(rings, MAX_ZOOM, opts.worldTo),
        {
          create: () => store.createUpload(outKey),
          complete: (id, parts) => store.completeUpload(outKey, id, parts),
        },
        opts.maxBytes,
      );
      return done.layout.header;
    } finally {
      await doStep(`${label}: remove temporary objects`, async () => {
        await store.deleteAll((await store.list(tmp)).map((o) => o.key));
      });
    }
  }

  /** Compare sample tiles of `key` with the build; also opens it with the serving reader. */
  private async samples(key: string, build: string, places: readonly Sample[]) {
    const bucket = this.env.MAPS_BUCKET;
    // The archive must open with the same reader the API serves it with.
    await openArchiveUncached(this.env, key).getHeader();
    const readOut = async (o: number, l: number): Promise<Uint8Array> => {
      const obj = await bucket.get(key, { range: { offset: o, length: l } });
      if (!obj) throw new Error(`${key} is missing`);
      return new Uint8Array(await (obj as R2ObjectBody).arrayBuffer());
    };
    const up = new HttpUpstream(buildUrl(build), null);
    const read = (o: number, l: number) => up.read(o, l);
    const outHeader = readHeader(await readOut(0, 127));
    const srcHeader = readHeader(await read(0, 127));
    const out = [];
    for (const t of places) {
      const id = tileId(t.z, t.x, t.y);
      const mine = await readTile(readOut, outHeader, id);
      const theirs = await readTile(read, srcHeader, id);
      out.push({
        ...t,
        empty: theirs === null,
        found: mine !== null || theirs === null,
        same:
          (mine === null && theirs === null) ||
          (!!mine && !!theirs && equal(mine, theirs)),
      });
    }
    return { header: outHeader, samples: out };
  }

  // ---- refresh ------------------------------------------------------------------

  private async refresh(
    doStep: StepRunner,
    step: WorkflowStep,
    run: string,
    params: Params,
  ): Promise<Record<string, unknown>> {
    const env = this.env;
    const choice = await doStep("choose a build", async () => {
      const { doc, etag } = await this.readPointer();
      const res = await fetch(BUILDS_URL);
      if (!res.ok) throw new Error(`builds list answered ${res.status}`);
      const pick = pickBuild(await res.json(), {
        currentBuild: doc?.build,
        skipThrough: doc?.skip_through,
        requested: params.build,
        force: params.force,
      });
      return { pick, current: doc, pointerEtag: etag };
    });
    const pick = choice.pick;
    if (pick.action === "skip") return { skipped: pick.reason };
    if (pick.action === "fail") throw new NonRetryableError(pick.reason);

    const source = await doStep("check the build", async () => {
      const res = await fetch(buildUrl(pick.build), { method: "HEAD" });
      if (!res.ok)
        throw new Error(`build ${pick.build} answered ${res.status}`);
      return {
        etag: res.headers.get("ETag"),
        bytes: Number(res.headers.get("Content-Length")) || 0,
      };
    });

    const outKey = `${ARCHIVE_PREFIX}${pick.build}-${run}.pmtiles`;
    const bounds = bboxOf(REGIONS);
    await this.extract(
      doStep,
      "refresh",
      pick.build,
      source.etag,
      REGIONS,
      `${TMP_PREFIX}${run}/`,
      outKey,
      { worldTo: WORLD_ZOOM },
    );

    const verdict = await doStep("check the new archive", async () => {
      const head = await env.MAPS_BUCKET.head(outKey);
      if (!head) throw new Error(`${outKey} is missing`);
      const live = choice.current ?? fromVars(env, DEFAULT_TILES_KEY);
      const liveHead = await env.MAPS_BUCKET.head(live.key);
      const { header, samples } = await this.samples(
        outKey,
        pick.build,
        sampleTiles(MAX_ZOOM, bounds, WORLD_ZOOM),
      );
      const problems = checkArchive({
        header,
        bytes: head.size,
        previousBytes: liveHead?.size ?? 0,
        maxZoom: MAX_ZOOM,
        bounds,
        samples,
        minBytes: MIN_REFRESH_BYTES,
      });
      return { problems, bytes: head.size, etag: head.etag };
    });
    if (verdict.problems.length > 0) {
      throw new NonRetryableError(
        `new archive failed its checks: ${verdict.problems.join("; ")}`,
      );
    }

    // Before the switch, so nobody meets an empty cache. Best effort: the
    // storage Worker's own schedule does the same within four hours.
    await doStep("load the busy places of the new archive", async () => {
      try {
        const res = await env.STORAGE?.fetch(
          `${STORAGE_ORIGIN}${preloadPath(outKey)}`,
          { method: "POST" },
        );
        await res?.body?.cancel();
        return { status: res?.status ?? 0 };
      } catch (err) {
        return { status: 0, error: String(err).slice(0, 200) };
      }
    });

    const outcome = await publish(
      doStep,
      {
        pointer: this.pointer(),
        // Every data centre and isolate picks the switch up within about
        // two minutes of its next request (src/current.ts).
        wait: () =>
          step.sleep("let the switch reach every data centre", "3 minutes"),
        smoke: () =>
          this.smoke(sampleTiles(MAX_ZOOM, bounds).slice(0, 7), verdict.etag),
        list: () => this.store().list(ARCHIVE_PREFIX),
        deleteAll: (keys) => this.store().deleteAll(keys),
        now: () => new Date(),
      },
      {
        next: () =>
          nextPointer({
            build: pick.build,
            run,
            key: outKey,
            bytes: verdict.bytes,
            schema: pick.version,
            now: new Date().toISOString(),
            current: choice.current,
            fallback: fromVars(env, DEFAULT_TILES_KEY),
          }),
        expectedEtag: choice.pointerEtag,
      },
    );
    if (outcome.switchedBack) {
      throw new NonRetryableError(
        `the API did not serve the new archive, switched back: ${outcome.failures.join("; ")}`,
      );
    }
    const removed = outcome.removed;
    return {
      build: pick.build,
      key: outKey,
      bytes: verdict.bytes,
      removed: removed.length,
    };
  }

  /** Fetch sample tiles through the live code, as a visitor would; returns what went wrong. */
  private async smoke(
    places: readonly Sample[],
    archiveEtag: string,
    /** What a region's check adds: its tiles are known to hold something. */
    region: { env?: Partial<Env>; filled?: boolean } = {},
  ): Promise<string[]> {
    const env = this.env;
    const { default: app } = await import("../index");
    const base = (env.PUBLIC_BASE_URL || "https://maps.nyuchi.com").replace(
      /\/$/,
      "",
    );
    const failures: string[] = [];
    for (const t of places) {
      const res = await app.fetch(
        new Request(`${base}/v1/tiles/${t.z}/${t.x}/${t.y}.mvt`),
        {
          ...env,
          EDGE_CACHE: "off",
          ORIGIN_AUTH: "off",
          RATE_LIMITER: undefined,
          ...region.env,
        },
        {
          waitUntil: () => {},
          passThroughOnException: () => {},
          props: {},
        } as unknown as ExecutionContext,
      );
      await res.body?.cancel();
      if (res.status !== 200 && (region.filled || res.status !== 204))
        failures.push(`${t.name} z${t.z}: ${res.status}`);
      else if (
        res.status === 200 &&
        !servesArchive(res.headers.get("ETag"), archiveEtag)
      ) {
        failures.push(`${t.name} z${t.z}: served from another archive`);
      }
    }
    return failures;
  }

  // ---- regions --------------------------------------------------------------------

  private async regions(
    doStep: StepRunner,
    run: string,
  ): Promise<Record<string, unknown>> {
    if (this.env.ONDEMAND_REGIONS !== "on" || !this.env.DEMAND)
      return { skipped: "regions are off" };
    // Places somebody is waiting for come first, and a long queue leaves the
    // refreshing to a later run.
    const queue = await this.buildQueued(doStep, run);
    const built = (queue.built as string[] | undefined) ?? [];
    return {
      ...queue,
      ...(await this.refreshRegions(doStep, run, CELLS_PER_RUN - built.length)),
    };
  }

  /**
   * Bring up to `limit` stored regions to the newest build, when they are
   * older than the archive the main map is on. So they follow the weekly
   * refresh, after it has been checked, and never run ahead of a failed one.
   */
  private async refreshRegions(
    doStep: StepRunner,
    run: string,
    limit: number,
  ): Promise<Record<string, unknown>> {
    const refreshed: string[] = [];
    const failed: string[] = [];
    let build: { build: string; etag: string | null } | undefined;
    for (let i = 0; i < limit; i++) {
      const claim = await doStep(`find a region to refresh ${i}`, async () => {
        const { doc } = await this.readPointer();
        return doc?.build
          ? ledgerStub(this.env).claimRefresh(doc.build, 6 * 3600)
          : null;
      });
      if (!claim) break;
      const cell = parseCell(claim.cell)!;
      const bounds = cellBbox(cell);
      const places = cellSamples(claim.cell, bounds, MAX_ZOOM);
      const outcome = await refreshRegion(
        doStep,
        {
          ledger: ledgerStub(this.env),
          chooseBuild: async () => (build ??= await this.newestBuild(doStep)),
          extract: async (b, key) => {
            await this.extract(
              doStep,
              `refresh ${claim.cell}`,
              b.build,
              b.etag,
              ringsOfCell(claim.cell),
              `${TMP_PREFIX}${run}-${cell.x}-${cell.y}/`,
              key,
              { maxBytes: MAX_REGION_BYTES },
            );
          },
          inspect: async (b, key) => {
            const head = await this.env.MAPS_BUCKET.head(key);
            if (!head) throw new Error(`${key} is missing`);
            const { header, samples } = await this.samples(
              key,
              b.build,
              places,
            );
            return {
              problems: checkArchive({
                header,
                bytes: head.size,
                previousBytes: claim.live.bytes,
                maxZoom: MAX_ZOOM,
                bounds,
                samples,
                minBytes: 0,
              }),
              etag: head.etag,
              // Tiles the region path answers, and that hold something.
              live: samples
                .filter((s) => s.z >= 6 && !s.empty)
                .map(({ name, z, x, y }) => ({ name, z, x, y })),
            };
          },
          // TTL 0: the manifest as the bucket has it, not a kept copy.
          smoke: (live, etag) =>
            this.smoke(live, etag, {
              env: { MANIFEST_TTL_SECONDS: "0" },
              filled: true,
            }),
          buildUrl,
        },
        claim,
      );
      if (outcome.ok) {
        refreshed.push(claim.cell);
      } else {
        failed.push(claim.cell);
        // Only the last try is a failure worth an alert; the area stays on
        // its old data, and the next build gets a fresh set of tries.
        logEvent("maps.refresh", {
          mode: "regions",
          run,
          cell: claim.cell,
          result: outcome.gaveUp ? "failed" : "retry",
          error: outcome.error,
        });
      }
    }
    if (refreshed.length === 0 && failed.length === 0) return {};
    const removed = await removeReplaced(doStep, {
      ledger: ledgerStub(this.env),
      manifest: async () => {
        const object = await this.env.MAPS_BUCKET.get(manifestKey(this.env));
        return object
          ? parseManifest(await (object as R2ObjectBody).text())
          : null;
      },
      deleteAll: (keys) => this.store().deleteAll(keys),
      now: () => Date.now(),
    });
    return { refreshed, notRefreshed: failed, removed: removed.length };
  }

  private async newestBuild(
    doStep: StepRunner,
  ): Promise<{ build: string; etag: string | null }> {
    return doStep("choose a build", async () => {
      const res = await fetch(BUILDS_URL);
      if (!res.ok) throw new Error(`builds list answered ${res.status}`);
      const pick = pickBuild(await res.json(), { force: true });
      if (pick.action !== "refresh") throw new NonRetryableError(pick.reason);
      const head = await fetch(buildUrl(pick.build), { method: "HEAD" });
      if (!head.ok)
        throw new Error(`build ${pick.build} answered ${head.status}`);
      return { build: pick.build, etag: head.headers.get("ETag") };
    });
  }

  private async buildQueued(
    doStep: StepRunner,
    run: string,
  ): Promise<Record<string, unknown>> {
    const queued = await doStep("look for queued cells", async () => {
      const s = await ledgerStub(this.env).state();
      return s.pending;
    });
    if (queued === 0) return { skipped: "no cells queued" };
    const build = await this.newestBuild(doStep);
    const built: string[] = [];
    for (let i = 0; i < CELLS_PER_RUN; i++) {
      const claim = await doStep(`claim cell ${i}`, () =>
        ledgerStub(this.env).claim(6 * 3600),
      );
      if (!claim) break;
      const parsed = parseCell(claim.cell)!;
      const key = `tiles/regions/6-${parsed.x}-${parsed.y}-${build.build}.pmtiles`;
      try {
        await this.extract(
          doStep,
          `cell ${claim.cell}`,
          build.build,
          build.etag,
          ringsOfCell(claim.cell),
          `${TMP_PREFIX}${run}-${parsed.x}-${parsed.y}/`,
          key,
          { maxBytes: MAX_REGION_BYTES },
        );
        const done = await doStep(
          `publish cell ${claim.cell}`,
          async (): Promise<{ ok: boolean; error?: string }> => {
            const r = (await ledgerStub(this.env).complete({
              lease: claim.lease,
              cell: claim.cell,
              key,
              build: build.build,
              upstream_url: buildUrl(build.build),
            })) as CompleteResult;
            return r.ok ? { ok: true } : { ok: false, error: r.error };
          },
        );
        if (!done.ok)
          throw new NonRetryableError(done.error ?? "not published");
        built.push(claim.cell);
      } catch (err) {
        await doStep(`give back cell ${claim.cell}`, () =>
          ledgerStub(this.env).fail({
            lease: claim.lease,
            cell: claim.cell,
            error: String(err).slice(0, 300),
            permanent:
              err instanceof NonRetryableError || err instanceof ExtractRefused,
          }),
        );
      }
    }
    return { build: build.build, built };
  }

  /**
   * Retry a region that failed for good. The regions job runs straight after,
   * so the result says whether the retry worked: `state` is "done", or
   * "pending"/"dead" with the reason in `last_error`.
   */
  private async rearm(
    doStep: StepRunner,
    run: string,
    input: string | undefined,
  ): Promise<Record<string, unknown>> {
    if (this.env.ONDEMAND_REGIONS !== "on" || !this.env.DEMAND)
      return { skipped: "regions are off" };
    if (input === undefined) {
      const dead = await doStep("list dead cells", async () =>
        ledgerStub(this.env).deadCells(),
      );
      return { dead };
    }
    const cell = await doStep("rearm the cell", async () => {
      try {
        const id = cellToRearm(input);
        await rearmCell(ledgerStub(this.env), id);
        return id;
      } catch (err) {
        if (err instanceof RearmRefused)
          throw new NonRetryableError(err.message);
        throw err;
      }
    });
    const built = await this.buildQueued(doStep, run);
    const status = await doStep("check the cell", async () =>
      ledgerStub(this.env).cellStatus(cell),
    );
    return { ...built, ...status };
  }

  // ---- dry run and rollback -------------------------------------------------------------

  private async dryRun(
    doStep: StepRunner,
    run: string,
  ): Promise<Record<string, unknown>> {
    const build = await doStep("choose a build", async () => {
      const res = await fetch(BUILDS_URL);
      if (!res.ok) throw new Error(`builds list answered ${res.status}`);
      const pick = pickBuild(await res.json(), { force: true });
      if (pick.action !== "refresh") throw new NonRetryableError(pick.reason);
      return pick.build;
    });
    const rings = ringsOfCell(DRY_RUN_CELL);
    const key = `${TMP_PREFIX}dry-${run}.pmtiles`;
    try {
      const header = await this.extract(
        doStep,
        "dry run",
        build,
        null,
        rings,
        `${TMP_PREFIX}${run}/`,
        key,
      );
      const report = await doStep("compare with the build", async () => {
        const { samples } = await this.samples(
          key,
          build,
          sampleTiles(MAX_ZOOM, bboxOf(rings)),
        );
        const head = await this.env.MAPS_BUCKET.head(key);
        return { samples, bytes: head?.size ?? 0 };
      });
      const bad = report.samples.filter((s) => !s.found || !s.same);
      if (bad.length > 0) {
        throw new NonRetryableError(
          `dry run: ${bad.length} sample tiles differ from the build`,
        );
      }
      return {
        build,
        cell: DRY_RUN_CELL,
        bytes: report.bytes,
        tiles: header.numAddressedTiles,
        samples: report.samples.length,
      };
    } finally {
      await doStep("remove the dry-run archive", () =>
        this.env.MAPS_BUCKET.delete(key),
      );
    }
  }

  private async rollback(doStep: StepRunner): Promise<Record<string, unknown>> {
    return doStep("switch back", async () => {
      const { doc, etag } = await this.readPointer();
      const back = rollbackPointer(doc, new Date().toISOString());
      if (!back)
        throw new NonRetryableError("no previous archive to switch back to");
      await this.writePointer(back, etag);
      return { key: back.key, version: back.version };
    });
  }
}

function equal(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
