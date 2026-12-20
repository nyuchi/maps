#!/usr/bin/env node
/**
 * Daily requests per app, from the nyuchi_maps_usage Analytics Engine
 * dataset that src/usage.ts writes. See docs/usage.md.
 *
 *   CLOUDFLARE_ACCOUNT_ID=... CLOUDFLARE_API_TOKEN=... \
 *     node scripts/usage-report.mjs [--days 30] [--all-routes] [--include-builder] [--json]
 *
 * The token needs only "Account Analytics: Read". Nothing here is public: the
 * numbers name calling apps, so they are read with the owner's own token, not
 * through a Worker route.
 *
 * By default it counts /v1 API use only (tiles, TileJSON, styles, fonts,
 * sprites) and leaves out the region builder; --all-routes adds the map page,
 * health checks and the rest, and --include-builder adds the builder.
 */

const DATASET = "nyuchi_maps_usage";
const API_ROUTES = [
  "tiles",
  "tilejson",
  "styles",
  "fonts",
  "sprites",
  "v1-other",
];

function parseArgs(argv) {
  const opts = { days: 30, allRoutes: false, builder: false, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--days") {
      const n = Number(argv[++i]);
      if (!Number.isInteger(n) || n < 1 || n > 90) {
        throw new Error("--days must be a whole number from 1 to 90");
      }
      opts.days = n;
    } else if (a === "--all-routes") opts.allRoutes = true;
    else if (a === "--include-builder") opts.builder = true;
    else if (a === "--json") opts.json = true;
    else throw new Error(`unknown argument: ${a}`);
  }
  return opts;
}

/** The SQL, built only from validated options (no caller input). */
export function buildQuery({ days, allRoutes, builder }) {
  const where = [`timestamp > NOW() - INTERVAL '${days}' DAY`];
  if (!builder) where.push("blob2 != 'builder'");
  if (!allRoutes) {
    where.push(`blob3 IN (${API_ROUTES.map((r) => `'${r}'`).join(", ")})`);
  }
  // Analytics Engine samples at high volume: SUM(_sample_interval) is the
  // estimated request count, not count().
  return `SELECT
  formatDateTime(toStartOfDay(timestamp), '%Y-%m-%d') AS day,
  blob1 AS app,
  blob2 AS kind,
  SUM(_sample_interval) AS requests
FROM ${DATASET}
WHERE ${where.join("\n  AND ")}
GROUP BY day, app, kind
ORDER BY day ASC, requests DESC
FORMAT JSON`;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const account = process.env.CLOUDFLARE_ACCOUNT_ID;
  const token = process.env.CLOUDFLARE_API_TOKEN;
  if (!account || !token) {
    throw new Error("set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN");
  }
  const res = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(account)}/analytics_engine/sql`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: buildQuery(opts),
    },
  );
  const text = await res.text();
  if (!res.ok)
    throw new Error(`Analytics Engine SQL API ${res.status}: ${text}`);
  const rows = JSON.parse(text).data ?? [];

  if (opts.json) {
    console.log(JSON.stringify(rows, null, 2));
    return;
  }
  if (rows.length === 0) {
    console.log(`No requests in the last ${opts.days} days.`);
    return;
  }
  const byDay = new Map();
  for (const r of rows) {
    const list = byDay.get(r.day) ?? [];
    list.push(r);
    byDay.set(r.day, list);
  }
  for (const [day, list] of byDay) {
    const total = list.reduce((s, r) => s + Number(r.requests), 0);
    console.log(`${day}  ${Math.round(total)} requests, ${list.length} apps`);
    for (const r of list) {
      console.log(
        `  ${String(Math.round(Number(r.requests))).padStart(8)}  ${r.app} (${r.kind})`,
      );
    }
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
