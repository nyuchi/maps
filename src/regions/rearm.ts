import { cellId, parseCell } from "./grid";
import type { CellStatus } from "./ledger";

/**
 * Put a dead map region back in the build queue: the part of the tiles
 * Workflow's "rearm" mode that decides (docs/tiles-refresh.md, "By hand").
 * The Workflow calls the ledger directly, so this needs no token and no
 * server.
 */

export interface RearmLedger {
  rearm(cell: string): Promise<boolean>;
  cellStatus(cell: string): Promise<CellStatus | null>;
}

/** This cell cannot be rearmed, and asking again will not change that. */
export class RearmRefused extends Error {}

/** The ledger's own spelling of a cell id ("6/05/31" is "6/5/31"). */
export function cellToRearm(input: unknown): string {
  const cell = typeof input === "string" ? parseCell(input) : null;
  if (!cell) {
    throw new RearmRefused(`not a z6 cell, such as "6/50/31": ${input}`);
  }
  return cellId(cell);
}

/**
 * Safe to repeat: when a Workflow step is retried after the ledger already
 * took the call, the cell is queued or building, which is what was asked for.
 */
export async function rearmCell(
  ledger: RearmLedger,
  cell: string,
): Promise<{ state: string }> {
  if (await ledger.rearm(cell)) return { state: "pending" };
  const status = await ledger.cellStatus(cell);
  if (status?.state === "pending" || status?.state === "building") {
    return { state: status.state };
  }
  throw new RearmRefused(
    status
      ? `cell ${cell} is not dead, it is ${status.state}`
      : `cell ${cell} was never asked for`,
  );
}
