import { describe, expect, it } from "vitest";
import {
  ARCHIVE_PREFIX,
  GRACE_DAYS,
  nextPointer,
  type PointerDoc,
} from "../src/refresh/policy";
import {
  PointerChanged,
  publish,
  r2Pointer,
  type PublishDeps,
} from "../src/refresh/publish";
import type { StepRunner } from "../src/refresh/run";

// The weekly refresh's switch, check and switch-back, with an in-memory
// pointer object that honours R2's ETag preconditions. Nothing here touches
// a real bucket or the live map.

const POINTER = "tiles/current.json";
const OLD = "tiles/basemap/20261214-oldrun.pmtiles";
const NEW = "tiles/basemap/20261221-newrun.pmtiles";
const NOW = new Date("2026-12-28T03:50:00Z");
const DAY = 86_400_000;

/** Enough of R2 for the pointer: get, and put with onlyIf. */
class PointerBucket {
  body: string | null = null;
  etag = 0;

  set(doc: PointerDoc): void {
    this.body = JSON.stringify(doc);
    this.etag += 1;
  }

  doc(): PointerDoc | null {
    return this.body ? (JSON.parse(this.body) as PointerDoc) : null;
  }

  async get(key: string) {
    if (key !== POINTER || this.body === null) return null;
    const body = this.body;
    return { etag: String(this.etag), text: async () => body };
  }

  async put(
    key: string,
    value: string,
    opts?: { onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string } },
  ) {
    if (key !== POINTER) throw new Error(`unexpected key ${key}`);
    const cond = opts?.onlyIf;
    if (
      cond?.etagMatches !== undefined &&
      cond.etagMatches !== String(this.etag)
    )
      return null;
    if (cond?.etagDoesNotMatch === "*" && this.body !== null) return null;
    this.body = value;
    this.etag += 1;
    return { etag: String(this.etag) };
  }
}

const live: PointerDoc = {
  key: OLD,
  version: "b20261214-oldrun",
  build: "20261214",
  previous: { key: "tiles/nyuchi-maps.pmtiles", version: "2" },
};

const next = (): PointerDoc =>
  nextPointer({
    build: "20261221",
    run: "newrun",
    key: NEW,
    bytes: 7.9e9,
    schema: "4",
    now: NOW.toISOString(),
    current: live,
    fallback: { key: "tiles/nyuchi-maps.pmtiles", version: "2" },
  });

interface Harness {
  bucket: PointerBucket;
  steps: string[];
  deleted: string[];
  doStep: StepRunner;
  deps: (smoke: PublishDeps["smoke"]) => PublishDeps;
}

function harness(): Harness {
  const bucket = new PointerBucket();
  bucket.set(live);
  const steps: string[] = [];
  const deleted: string[] = [];
  // Production retries a step five times; a thrown step still throws here.
  const doStep: StepRunner = async (name, fn) => {
    steps.push(name);
    return fn();
  };
  const archives = [
    { key: "tiles/nyuchi-maps.pmtiles", uploaded: NOW.getTime() - 90 * DAY },
    { key: OLD, uploaded: NOW.getTime() - 30 * DAY },
    { key: NEW, uploaded: NOW.getTime() - 1 * DAY },
    {
      key: `${ARCHIVE_PREFIX}20261130-older.pmtiles`,
      uploaded: NOW.getTime() - (GRACE_DAYS + 1) * DAY,
    },
    {
      key: `${ARCHIVE_PREFIX}20261207-recent.pmtiles`,
      uploaded: NOW.getTime() - (GRACE_DAYS - 1) * DAY,
    },
  ];
  return {
    bucket,
    steps,
    deleted,
    doStep,
    deps: (smoke) => ({
      pointer: r2Pointer(bucket as unknown as R2Bucket, POINTER),
      wait: async () => {
        steps.push("wait");
      },
      smoke,
      list: async () =>
        archives.filter((a) => a.key.startsWith(ARCHIVE_PREFIX)),
      deleteAll: async (keys) => void deleted.push(...keys),
      now: () => NOW,
    }),
  };
}

const etagOf = (b: PointerBucket) => String(b.etag);

describe("weekly refresh: switch, check, switch back", () => {
  it("keeps the new archive when the live check passes, and removes only old archives", async () => {
    const h = harness();
    const out = await publish(
      h.doStep,
      h.deps(async () => []),
      {
        next,
        expectedEtag: etagOf(h.bucket),
      },
    );
    expect(out.switchedBack).toBe(false);
    expect(h.steps).toEqual([
      "switch the live archive",
      "wait",
      "check the API serves it",
      "remove old archives",
    ]);
    const doc = h.bucket.doc()!;
    expect(doc.key).toBe(NEW);
    expect(doc.previous).toEqual({ key: OLD, version: live.version });
    // Only an archive past the grace period that is neither live nor the
    // one to switch back to; never the original file outside the prefix.
    expect(h.deleted).toEqual([`${ARCHIVE_PREFIX}20261130-older.pmtiles`]);
  });

  it("switches back when the live check finds a problem, and deletes nothing", async () => {
    const h = harness();
    const out = await publish(
      h.doStep,
      h.deps(async () => ["Harare z14: 503"]),
      { next, expectedEtag: etagOf(h.bucket) },
    );
    expect(out).toMatchObject({
      switchedBack: true,
      failures: ["Harare z14: 503"],
    });
    expect(h.steps).toEqual([
      "switch the live archive",
      "wait",
      "check the API serves it",
      "switch back",
    ]);
    const doc = h.bucket.doc()!;
    expect(doc.key).toBe(OLD);
    // A fresh version, so tiles cached from the new archive are retired.
    expect(doc.version).not.toBe(live.version);
    expect(doc.version.startsWith(live.version)).toBe(true);
    expect(doc.rolled_back_from?.key).toBe(NEW);
    // The next weekly run does not put the same build straight back.
    expect(doc.skip_through).toBe("20261221");
    expect(h.deleted).toEqual([]);
  });

  it("switches back when the live check cannot run at all", async () => {
    const h = harness();
    const out = await publish(
      h.doStep,
      h.deps(async () => {
        throw new Error("import failed");
      }),
      { next, expectedEtag: etagOf(h.bucket) },
    );
    expect(out.switchedBack).toBe(true);
    if (out.switchedBack)
      expect(out.failures[0]).toContain("the check could not run");
    expect(h.bucket.doc()!.key).toBe(OLD);
    expect(h.deleted).toEqual([]);
  });

  it("does not switch if the pointer changed after the build was chosen", async () => {
    const h = harness();
    const chosenEtag = etagOf(h.bucket);
    // Someone rolls back by hand while the extract runs.
    h.bucket.set({ ...live, version: "hand-rollback" });
    let smoked = false;
    await expect(
      publish(
        h.doStep,
        h.deps(async () => ((smoked = true), [])),
        { next, expectedEtag: chosenEtag },
      ),
    ).rejects.toBeInstanceOf(PointerChanged);
    expect(h.bucket.doc()!.version).toBe("hand-rollback");
    expect(smoked).toBe(false);
    expect(h.deleted).toEqual([]);
  });

  it("leaves a newer choice alone when switching back", async () => {
    const h = harness();
    const out = await publish(
      h.doStep,
      h.deps(async () => {
        // While the check ran, someone pointed the map elsewhere.
        h.bucket.set({ key: OLD, version: "chosen-by-hand" });
        return ["Lagos z10: served from another archive"];
      }),
      { next, expectedEtag: etagOf(h.bucket) },
    );
    expect(out.switchedBack).toBe(true);
    expect(h.bucket.doc()!.version).toBe("chosen-by-hand");
  });

  it("writes the first pointer only when none exists", async () => {
    const bucket = new PointerBucket();
    const store = r2Pointer(bucket as unknown as R2Bucket, POINTER);
    expect(await store.read()).toEqual({ doc: null, etag: null });
    await store.write(live, null);
    expect(bucket.doc()!.key).toBe(OLD);
    await expect(store.write(live, null)).rejects.toBeInstanceOf(
      PointerChanged,
    );
  });
});
