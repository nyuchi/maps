import {
  DEFAULT_LIMITS,
  buildRoot,
  copy,
  layout,
  leafSizeFor,
  leaves,
  plan,
  startCopy,
  startWalk,
  totalEntries,
  walk,
  type ArchiveInfo,
  type CopyState,
  type LeafStep,
  type Layout,
  type Limits,
  type Plan,
  type Store,
  type UploadedPart,
  type Upstream,
  type WalkState,
} from "./extract";
import type { Intervals } from "./cover";

/**
 * The extract as a sequence of named steps. `step` is the Workflow's
 * step.do in production and a plain call in tests; every step's result is
 * small JSON, and the order of steps is the same on every replay.
 */
export type StepRunner = <T>(name: string, fn: () => Promise<T>) => Promise<T>;

export interface ExtractJob {
  /** Short label used in step names, such as "refresh" or "6/37/35". */
  label: string;
  tmp: string;
  outKey: string;
  info: ArchiveInfo;
  limits?: Limits;
}

/** The extract cannot succeed on a retry (empty or oversized region). */
export class ExtractRefused extends Error {}

export interface ExtractResult {
  layout: Pick<Layout, "header" | "totalBytes">;
  parts: number;
}

export async function runExtract(
  step: StepRunner,
  io: { up: Upstream; store: Store },
  job: ExtractJob,
  cover: () => Promise<Intervals>,
  multipart: {
    create: () => Promise<string>;
    complete: (uploadId: string, parts: UploadedPart[]) => Promise<void>;
  },
  maxBytes = Number.POSITIVE_INFINITY,
): Promise<ExtractResult> {
  const limits = job.limits ?? DEFAULT_LIMITS;
  const { up, store } = io;
  const p: Plan = await step(`${job.label}: read the source`, async () =>
    plan(up, store, job.tmp, await cover()),
  );

  let w: WalkState = startWalk();
  for (let i = 0; !w.done; i++) {
    const prev = w;
    w = await step(`${job.label}: directories ${i}`, () =>
      walk(up, store, p, prev, limits),
    );
  }

  const n = totalEntries(w);
  if (n === 0) throw new ExtractRefused("the region holds no tiles");
  if (w.dstEnd > maxBytes) {
    throw new ExtractRefused(
      `the region's tiles are ${w.dstEnd} bytes, over the ${maxBytes} limit`,
    );
  }
  let steps: LeafStep[] | null = null;
  let root =
    n <= 4096
      ? await step(`${job.label}: root`, async () => {
          const r = await buildRoot(store, p, w, null);
          return r ? Array.from(r) : null;
        })
      : null;
  for (
    let leafSize = leafSizeFor(n);
    !root;
    leafSize = Math.ceil(leafSize * 1.5)
  ) {
    const per = Math.max(
      leafSize,
      Math.floor(limits.entriesPerLeafStep / leafSize) * leafSize,
    );
    const made: LeafStep[] = [];
    for (let from = 0; from < n; from += per) {
      const to = Math.min(n, from + per);
      made.push(
        await step(`${job.label}: leaves ${leafSize} ${from}`, () =>
          leaves(store, p, w, leafSize, from, to, String(from)),
        ),
      );
    }
    steps = made;
    root = await step(`${job.label}: root ${leafSize}`, async () => {
      const r = await buildRoot(store, p, w, made);
      return r ? Array.from(r) : null;
    });
  }
  const rootBytes = new Uint8Array(root);
  const l: Layout = await step(`${job.label}: layout`, () =>
    layout(store, p, w, rootBytes, steps, job.info),
  );

  const uploadId = await step(`${job.label}: start upload`, multipart.create);
  let c: CopyState = startCopy();
  const parts: UploadedPart[] = [];
  for (let i = 0; !c.done; i++) {
    const prev = c;
    const r = await step(`${job.label}: copy ${i}`, () =>
      copy(up, store, l, job.outKey, uploadId, prev, limits),
    );
    parts.push(...r.parts);
    c = r.state;
  }
  await step(`${job.label}: finish upload`, () =>
    multipart.complete(uploadId, parts),
  );
  return {
    layout: { header: l.header, totalBytes: l.totalBytes },
    parts: parts.length,
  };
}
