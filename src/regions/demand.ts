import { allowedOrigins } from "../allowlist";
import { breaker } from "../breaker";
import { clientKey } from "../clientkey";
import { isOriginAllowed } from "../cors";
import type { Env } from "../types";
import { capsFrom, ledgerName, logEvent } from "./config";
import type { DemandLedger, RecordOutcome } from "./ledger";

export function ledgerStub(env: Env): DurableObjectStub<DemandLedger> {
  const ns = env.DEMAND!;
  return ns.get(ns.idFromName(ledgerName(env)));
}

/**
 * Demand needs a browser of ours: an Origin on the allow-list (KV, see
 * src/allowlist.ts, falling back to ALLOWED_ORIGINS), or a same-origin
 * fetch (Sec-Fetch-Site) from the map page, which sends no Origin and, with
 * no-referrer, no Referer. A script can fake both, so this is one layer next
 * to the per-client and global caps in the ledger, not the defence.
 * DEMAND_REQUIRE_ORIGIN=0 turns the check off.
 */
export async function mayCreateDemand(
  env: Env,
  headers: Headers,
): Promise<boolean> {
  if (env.DEMAND_REQUIRE_ORIGIN === "0") return true;
  if (headers.get("Sec-Fetch-Site") === "same-origin") return true;
  const origin = headers.get("Origin");
  return !!origin && isOriginAllowed(origin, await allowedOrigins(env));
}

/** Cells this isolate reported lately, so a busy cell is one call, not many. */
const recent = new Map<string, number>();
const RECENT_TTL_MS = 5 * 60_000;
const RECENT_MAX = 2000;

export function forgetRecentDemand(): void {
  recent.clear();
}

async function clientId(ip: string | undefined): Promise<string> {
  const day = new Date().toISOString().slice(0, 10);
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`${ip ? clientKey(ip) : "none"}|${day}`),
  );
  return [...new Uint8Array(digest)]
    .slice(0, 8)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** Record demand for one cell. Never throws: a ledger fault must not hurt a tile. */
export async function reportDemand(
  env: Env,
  input: { cell: string; tile: string; ip: string | undefined },
): Promise<RecordOutcome | "skipped"> {
  const now = Date.now();
  const memo = `${input.cell}|${input.tile}`;
  const until = recent.get(memo);
  if (until !== undefined && until > now) return "skipped";
  if (recent.size >= RECENT_MAX) recent.clear();
  recent.set(memo, now + RECENT_TTL_MS);
  // While the ledger keeps failing, stop calling it: demand is best effort
  // and must never queue work behind a sick Durable Object.
  const ledger = breaker(env, "ledger");
  if (!ledger.allow()) {
    recent.delete(memo);
    logEvent("maps.demand", { outcome: "breaker_open", cell: input.cell });
    return "skipped";
  }
  try {
    const outcome = await ledgerStub(env).record(
      {
        cell: input.cell,
        tile: input.tile,
        client: await clientId(input.ip),
      },
      capsFrom(env),
    );
    ledger.success();
    logEvent("maps.demand", { outcome, cell: input.cell });
    if (outcome === "recorded") await startRegionBuild(env, input.cell);
    return outcome;
  } catch (err) {
    ledger.failure();
    recent.delete(memo);
    logEvent("maps.demand", {
      outcome: "error",
      cell: input.cell,
      error: String(err),
    });
    return "skipped";
  }
}

/**
 * A cell has just been queued: start the tiles Workflow (src/refresh) to
 * build it now rather than at its next 30-minute run. The instance id names
 * the cell and the minute, so a burst of queued cells starts one run each at
 * most. Never throws.
 */
export async function startRegionBuild(env: Env, cell: string): Promise<void> {
  if (!env.TILES_WORKFLOW || env.REGION_BUILD_ON_DEMAND === "off") return;
  const minute = new Date().toISOString().slice(0, 16).replace(/\D/g, "");
  try {
    await env.TILES_WORKFLOW.create({
      id: `region-${cell.replace(/\//g, "-")}-${minute}`,
      params: { mode: "regions" },
    });
  } catch (err) {
    logEvent("maps.demand", {
      outcome: "build_not_started",
      cell,
      error: String(err),
    });
  }
}
