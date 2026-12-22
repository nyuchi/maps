/** One read of the storage Worker, through the cache in front of it. */
export type Ask = (path: string) => Promise<Response>;

const AT_ONCE = 6;

/**
 * Ask for every path, a few at a time, and count how each was answered: `hit`
 * was cached already, `miss` is cached from now on. What is cached costs one
 * lookup and no read, so running this often is safe: it fills the gaps that a
 * new archive, an expiry or a new place leaves.
 */
export async function loadAll(
  paths: string[],
  ask: Ask,
): Promise<Record<string, number>> {
  const seen: Record<string, number> = {};
  const hits: number[] = [];
  let next = 0;
  const work = async () => {
    for (let path = paths[next++]; path; path = paths[next++]) {
      let outcome: string;
      const started = Date.now();
      try {
        const res = await ask(path);
        await res.arrayBuffer();
        outcome = res.ok
          ? (res.headers.get("Cf-Cache-Status") ?? "none").toLowerCase()
          : `http_${res.status}`;
      } catch {
        outcome = "failed";
      }
      if (outcome === "hit") hits.push(Date.now() - started);
      seen[outcome] = (seen[outcome] ?? 0) + 1;
    }
  };
  await Promise.all(Array.from({ length: AT_ONCE }, work));
  hits.sort((a, b) => a - b);
  const middle = hits[Math.floor(hits.length / 2)];
  return {
    tiles: paths.length,
    ...seen,
    // How long a cached one takes from here: the wait a visitor nearby has.
    ...(middle === undefined ? {} : { hit_ms: middle }),
  };
}
