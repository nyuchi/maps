import type {
  CompleteInput,
  CompleteResult,
  RefreshClaim,
} from "../regions/ledger";
import type { Manifest } from "../regions/manifest";
import { parseCell } from "../regions/grid";
import { GRACE_DAYS, type Sample } from "./policy";
import { ExtractRefused, type StepRunner } from "./run";

/**
 * Bringing one stored region up to a new build. Like the weekly refresh
 * (./publish.ts) it builds beside what is live, checks, switches, checks the
 * live API, and switches back when that fails; unlike it, what goes wrong
 * stays with this region: nothing here throws for a bad archive, and the main
 * map's pointer is never touched. Kept apart from the Workflow class so the
 * switch-back can be tested without one (test/refresh-regions.test.ts).
 */

export interface Build {
  build: string;
  etag: string | null;
}

export interface Inspection {
  /** Every reason the archive is not fit to serve; empty when it is. */
  problems: string[];
  etag: string;
  /** Tiles to ask the live API for after the switch. */
  live: Sample[];
}

export interface RefreshLedger {
  completeRefresh(input: CompleteInput): Promise<CompleteResult>;
  failRefresh(input: {
    lease: string;
    cell: string;
    key: string;
    build: string;
    error: string;
    permanent?: boolean;
  }): Promise<{ ok: boolean; gaveUp?: boolean }>;
  revertRefresh(input: {
    cell: string;
    from: string;
    to: string;
    error: string;
  }): Promise<CompleteResult>;
}

export interface RefreshRegionDeps {
  ledger: RefreshLedger;
  chooseBuild: () => Promise<Build>;
  /** Cut the region into `key` (its own steps). */
  extract: (build: Build, key: string) => Promise<void>;
  inspect: (build: Build, key: string) => Promise<Inspection>;
  /** Fetch tiles through the live code; returns what went wrong. */
  smoke: (live: Sample[], etag: string) => Promise<string[]>;
  buildUrl: (build: string) => string;
}

export type RefreshOutcome =
  | { ok: true; key: string }
  /** `gaveUp`: not tried again until the next build. */
  | { ok: false; gaveUp: boolean; error: string };

const short = (err: unknown): string => String(err).slice(0, 300);

export async function refreshRegion(
  doStep: StepRunner,
  deps: RefreshRegionDeps,
  claim: RefreshClaim,
): Promise<RefreshOutcome> {
  const { cell, lease } = claim;
  const { x, y } = parseCell(cell)!;
  let build: Build | undefined;
  let key = "";
  let found: Inspection;
  try {
    build = await deps.chooseBuild();
    key = `tiles/regions/6-${x}-${y}-${build.build}.pmtiles`;
    const from = build;
    await deps.extract(from, key);
    found = await doStep(`check refreshed ${cell}`, () =>
      deps.inspect(from, key),
    );
    if (found.problems.length > 0)
      throw new Error(`failed its checks: ${found.problems.join("; ")}`);
    const done = await doStep(`publish refreshed ${cell}`, () =>
      deps.ledger.completeRefresh({
        lease,
        cell,
        key,
        build: from.build,
        upstream_url: deps.buildUrl(from.build),
      }),
    );
    if (!done.ok) throw new Error(done.error);
  } catch (err) {
    const error = short(err);
    const r = await doStep(`give back refreshed ${cell}`, () =>
      deps.ledger.failRefresh({
        lease,
        cell,
        key,
        build: build?.build ?? "",
        error,
        permanent: err instanceof ExtractRefused,
      }),
    );
    return { ok: false, gaveUp: r.gaveUp ?? false, error };
  }

  // A check that cannot run at all is a failed check, as for the main map.
  let failures: string[];
  try {
    failures = await doStep(`check the API serves refreshed ${cell}`, () =>
      deps.smoke(found.live, found.etag),
    );
  } catch (err) {
    failures = [`the check could not run: ${short(err)}`];
  }
  if (failures.length === 0) return { ok: true, key };

  const error = `switched back: ${failures.join("; ")}`.slice(0, 300);
  await doStep(`switch ${cell} back`, async () => {
    const r = await deps.ledger.revertRefresh({
      cell,
      from: key,
      to: claim.live.key,
      error,
    });
    // Retried by the Workflow: the map must not stay on this archive.
    if (!r.ok) throw new Error(r.error);
    return r;
  });
  return { ok: false, gaveUp: true, error };
}

/**
 * Delete region archives that were replaced more than GRACE_DAYS ago: only
 * files the ledger itself took out of use, and never one the manifest in the
 * bucket names.
 */
export async function removeReplaced(
  doStep: StepRunner,
  deps: {
    ledger: {
      replacedBefore(before: number): Promise<string[]>;
      forgetReplaced(keys: string[]): Promise<void>;
    };
    manifest: () => Promise<Manifest | null>;
    deleteAll: (keys: string[]) => Promise<void>;
    now: () => number;
  },
): Promise<string[]> {
  return doStep("remove replaced regions", async () => {
    const old = await deps.ledger.replacedBefore(
      deps.now() - GRACE_DAYS * 86_400_000,
    );
    if (old.length === 0) return [];
    const manifest = await deps.manifest();
    if (!manifest) return [];
    const live = new Set(manifest.regions.map((r) => r.key));
    const keys = old.filter((k) => !live.has(k));
    await deps.deleteAll(keys);
    await deps.ledger.forgetReplaced(keys);
    return keys;
  });
}
