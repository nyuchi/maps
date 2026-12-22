import {
  GRACE_DAYS,
  cleanupPlan,
  rollbackPointer,
  type PointerDoc,
} from "./policy";
import type { StepRunner } from "./run";

/**
 * The last part of a weekly refresh, once the new archive has passed its
 * checks: switch the live pointer, wait, check the live API serves the new
 * archive, and switch back if it does not. Kept apart from the Workflow
 * class so the switch and the switch-back can be tested without one
 * (test/publish.test.ts). Step names are the Workflow's: do not rename them,
 * a run in progress replays by name.
 */

/** The pointer changed under us (another run, or a hand rollback). */
export class PointerChanged extends Error {}

export interface PointerStore {
  /** The pointer as stored, and its ETag (both null when there is none). */
  read(): Promise<{ doc: PointerDoc | null; etag: string | null }>;
  /** Write only if the pointer still has `etag` (or, for null, does not exist). */
  write(doc: PointerDoc, etag: string | null): Promise<void>;
}

/** The pointer object in R2, written with an ETag precondition. */
export function r2Pointer(
  bucket: Pick<R2Bucket, "get" | "put">,
  key: string,
): PointerStore {
  return {
    async read() {
      const object = await bucket.get(key);
      if (!object) return { doc: null, etag: null };
      try {
        const doc = JSON.parse(
          await (object as R2ObjectBody).text(),
        ) as PointerDoc;
        return { doc, etag: object.etag };
      } catch {
        return { doc: null, etag: object.etag };
      }
    },
    async write(doc, etag) {
      const put = await bucket.put(key, JSON.stringify(doc, null, 2), {
        httpMetadata: {
          contentType: "application/json",
          cacheControl: "no-store",
        },
        onlyIf: etag ? { etagMatches: etag } : { etagDoesNotMatch: "*" },
      });
      if (!put)
        throw new PointerChanged("the pointer changed while the refresh ran");
    },
  };
}

export interface PublishDeps {
  pointer: PointerStore;
  /** Give every data centre time to pick the switch up. */
  wait: () => Promise<void>;
  /** Fetch sample tiles through the live code; returns what went wrong. */
  smoke: () => Promise<string[]>;
  /** Archives under ARCHIVE_PREFIX, with upload times (ms). */
  list: () => Promise<ReadonlyArray<{ key: string; uploaded: number }>>;
  deleteAll: (keys: string[]) => Promise<void>;
  now: () => Date;
}

export type PublishOutcome =
  | { switchedBack: false; pointer: PointerDoc; removed: string[] }
  | { switchedBack: true; pointer: PointerDoc; failures: string[] };

export async function publish(
  doStep: StepRunner,
  deps: PublishDeps,
  o: {
    /** The new pointer (from nextPointer). */
    next: () => PointerDoc;
    /** The pointer ETag read when the run chose its build. */
    expectedEtag: string | null;
  },
): Promise<PublishOutcome> {
  const pointer = await doStep("switch the live archive", async () => {
    const doc = o.next();
    await deps.pointer.write(doc, o.expectedEtag);
    return doc;
  });

  await deps.wait();

  // A check that cannot run at all (it threw on every retry) is a failed
  // check: the live map must not stay on an archive nobody has confirmed.
  let failures: string[];
  try {
    failures = await doStep("check the API serves it", deps.smoke);
  } catch (err) {
    failures = [`the check could not run: ${String(err).slice(0, 200)}`];
  }

  if (failures.length > 0) {
    await doStep("switch back", async () => {
      const { doc, etag } = await deps.pointer.read();
      // Someone else has moved the pointer since: leave their choice alone.
      if (doc?.key !== pointer.key) return;
      const back = rollbackPointer(doc, deps.now().toISOString());
      if (back) await deps.pointer.write(back, etag);
    });
    return { switchedBack: true, pointer, failures };
  }

  const removed = await doStep("remove old archives", async () => {
    const keys = cleanupPlan(await deps.list(), {
      current: pointer,
      nowMs: deps.now().getTime(),
      graceDays: GRACE_DAYS,
    });
    await deps.deleteAll(keys);
    return keys;
  });
  return { switchedBack: false, pointer, removed };
}
