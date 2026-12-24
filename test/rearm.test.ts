import { env as workerEnv } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  RearmRefused,
  cellToRearm,
  rearmCell,
  type RearmLedger,
} from "../src/regions/rearm";

// Retrying a dead region from the tiles Workflow, against the real ledger
// Durable Object. No token, no route and no network.

const CAPS = {
  minTiles: 1,
  ipCellsPerDay: 5,
  ipHitsPerDay: 300,
  newCellsPerDay: 40,
  maxPending: 100,
  upstreamPerDay: 1,
};

function ledger() {
  const ns = workerEnv.DEMAND!;
  return ns.get(ns.idFromName(`rearm-${crypto.randomUUID()}`));
}

/** Queue a cell, fail it for good and return the ledger. */
async function withDeadCell(cell: string) {
  const stub = ledger();
  await stub.record({ cell, tile: "8/20/20", client: "a" }, CAPS);
  const claim = await stub.claim(600);
  await stub.fail({
    lease: claim!.lease,
    cell,
    error: "over 1 GiB",
    permanent: true,
  });
  return stub;
}

describe("rearm", () => {
  it("lists dead cells with the reason, and only those", async () => {
    const stub = await withDeadCell("6/5/5");
    await stub.record({ cell: "6/5/6", tile: "8/20/24", client: "a" }, CAPS);
    expect(await stub.deadCells()).toEqual([
      { cell: "6/5/5", state: "dead", attempts: 1, last_error: "over 1 GiB" },
    ]);
  });

  it("puts a dead cell back in the queue with its attempts reset", async () => {
    const stub = await withDeadCell("6/5/5");
    expect(await stub.claim(600)).toBeNull();
    expect(await rearmCell(stub, "6/5/5")).toEqual({ state: "pending" });
    expect(await stub.deadCells()).toEqual([]);
    const claim = await stub.claim(600);
    expect(claim?.cell).toBe("6/5/5");
    expect(claim?.attempt).toBe(1);
  });

  it("accepts a repeat of the same call, as a retried step makes", async () => {
    const stub = await withDeadCell("6/5/5");
    await rearmCell(stub, "6/5/5");
    expect(await rearmCell(stub, "6/5/5")).toEqual({ state: "pending" });
    await stub.claim(600);
    expect(await rearmCell(stub, "6/5/5")).toEqual({ state: "building" });
  });

  it("refuses a cell that was never asked for", async () => {
    await expect(rearmCell(ledger(), "6/9/9")).rejects.toThrow(RearmRefused);
  });

  it("refuses a cell that is already published", async () => {
    const done: RearmLedger = {
      rearm: async () => false,
      cellStatus: async (cell) => ({
        cell,
        state: "done",
        attempts: 1,
        last_error: null,
      }),
    };
    await expect(rearmCell(done, "6/9/9")).rejects.toThrow("it is done");
  });

  it("takes only cells of the grid, in the ledger's spelling", () => {
    expect(cellToRearm("6/05/31")).toBe("6/5/31");
    for (const bad of ["", "6/64/0", "5/1/1", "6/1", "6/1/1/1", 6, null]) {
      expect(() => cellToRearm(bad)).toThrow(RearmRefused);
    }
  });
});
