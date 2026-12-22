// Replays the corpus against two origins and compares what a client can see:
// status, the headers that carry the contract, and the body BYTES (tiles are
// gzip passed through, so they are compared as received, not decoded).
//
//   node scripts/parity/parity.mjs --a http://127.0.0.1:8801 --b http://127.0.0.1:8802 \
//     [--auth-keys "k1:secret"] [--builder-token T] [--scenario] [--allow header,...]
//
// Exit status 1 when anything differs. `a` is the reference (TypeScript).

import http from "node:http";
import https from "node:https";
import { createHmac, randomBytes } from "node:crypto";
import { corpus } from "./corpus.mjs";

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => {
    if (a.startsWith("--"))
      acc.push([
        a.slice(2),
        all[i + 1] && !all[i + 1].startsWith("--") ? all[i + 1] : true,
      ]);
    return acc;
  }, []),
);
const A = args.a,
  B = args.b;
if (!A || !B) throw new Error("--a and --b are required");

// The headers that are part of the contract. Everything else (date, server,
// cf-*, alt-svc, report-to, ...) is the platform's.
const COMPARE = [
  "content-type",
  "cache-control",
  "link",
  "etag",
  "content-encoding",
  "vary",
  "x-tile-source",
  "x-origin-auth",
  "access-control-allow-origin",
  "access-control-allow-methods",
  "access-control-allow-headers",
  "access-control-max-age",
  "access-control-expose-headers",
  "location",
  "www-authenticate",
  "retry-after",
  "content-security-policy",
  "referrer-policy",
  "permissions-policy",
  "cross-origin-opener-policy",
  "cross-origin-resource-policy",
  "x-content-type-options",
];
const skip = new Set(
  String(args.skip ?? "")
    .split(",")
    .filter(Boolean),
);

function send(base, r) {
  return new Promise((resolve, reject) => {
    const u = new URL(r.path, base);
    const lib = u.protocol === "https:" ? https : http;
    const headers = {
      "Accept-Encoding": "gzip",
      "User-Agent": "nyuchi-parity/1",
      ...(r.headers ?? {}),
    };
    if (r.body !== undefined) headers["Content-Type"] ??= "application/json";
    const req = lib.request(
      {
        protocol: u.protocol,
        hostname: u.hostname,
        port: u.port,
        path: u.pathname + u.search,
        method: r.method ?? "GET",
        headers,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () =>
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks),
          }),
        );
      },
    );
    req.on("error", reject);
    req.setTimeout(30000, () => req.destroy(new Error("timeout")));
    if (r.body !== undefined) req.write(r.body);
    req.end();
  });
}

const keys = String(args["auth-keys"] ?? "");
const [kid, secret] = keys
  ? [keys.split(":")[0], keys.split(":").slice(1).join(":").split(",")[0]]
  : [];
function sign(method, target, o = {}) {
  const k = o.kid ?? kid;
  const t = String(Math.floor(Date.now() / 1000) - (o.age ?? 0));
  const n = randomBytes(18).toString("base64url");
  let v1 = createHmac("sha256", secret)
    .update(["nyuchi-origin-v1", method, target, t, n, k].join("\n"))
    .digest("hex");
  if (o.tamper) v1 = (v1[0] === "0" ? "1" : "0") + v1.slice(1);
  return `kid=${k},t=${t},n=${n},v1=${v1}`;
}

let total = 0,
  diffs = 0;
const shown = [];
function describe(r) {
  return `${r.status} ${r.body.length}b`;
}
function compare(name, ra, rb, normalize = (x) => x) {
  total++;
  const problems = [];
  if (ra.status !== rb.status)
    problems.push(`status ${ra.status} != ${rb.status}`);
  for (const h of COMPARE) {
    if (skip.has(h)) continue;
    const loc = (v) =>
      h === "location" && v ? v.replace(/^https?:\/\/[^/]+/, "") : v;
    const x = loc(normalize(ra.headers[h])),
      y = loc(normalize(rb.headers[h]));
    if (x !== y)
      problems.push(`${h}: ${JSON.stringify(x)} != ${JSON.stringify(y)}`);
  }
  if (!ra.body.equals(rb.body)) {
    const a = ra.body.toString("utf8"),
      b = rb.body.toString("utf8");
    const printable = (s) => !/[\u0000-\u0008]/.test(s) || args.verbose;
    if (printable(a) && printable(b)) {
      let i = 0;
      while (i < a.length && a[i] === b[i]) i++;
      problems.push(
        `body differs at ${i} (${ra.body.length}b vs ${rb.body.length}b): ${JSON.stringify(a.slice(Math.max(0, i - 40), i + 60))} vs ${JSON.stringify(b.slice(Math.max(0, i - 40), i + 60))}`,
      );
    } else {
      problems.push(
        `body bytes differ (${ra.body.length}b vs ${rb.body.length}b)`,
      );
    }
  }
  if (problems.length) {
    diffs++;
    if (shown.length < 300)
      shown.push(`DIFF ${name}\n   ${problems.join("\n   ")}`);
  }
}

const reqs = args["skip-corpus"]
  ? []
  : corpus({
      sign: keys ? sign : null,
      builderToken: args["builder-token"],
      authMode: args.mode,
      prod: Boolean(args.prod),
    });
// Sequential and interleaved A then B per request: the caches and the demand
// ledger see the same history on both sides.
for (const r of reqs) {
  const ra = await send(A, r);
  const rb = await send(B, r);
  compare(r.name ?? r.path, ra, rb);
}
console.log(`corpus: ${reqs.length} requests`);

// Scenario: demand -> claim -> complete -> served from the new region. Leases
// are random, so each side's own is substituted.
if (args.scenario) {
  const token = args["builder-token"];
  const bearer = { Authorization: `Bearer ${token}` };
  const results = {};
  for (const [label, base] of [
    ["a", A],
    ["b", B],
  ]) {
    const out = [];
    const step = async (name, r, norm) => {
      // Identity: the bodies carry random leases, which must not be compared
      // inside two different gzip streams.
      const res = await send(base, {
        ...r,
        headers: { "Accept-Encoding": "identity", ...(r.headers ?? {}) },
      });
      out.push({ name, res, norm });
      return res;
    };
    const origin = { Origin: "https://weather.mukoko.com" };
    for (const t of ["8/40/40", "8/40/41", "8/41/40", "8/41/41"]) {
      await step(`demand ${t}`, {
        path: `/v1/tiles/${t}.mvt`,
        headers: origin,
      });
      // The ledger is reached from waitUntil: give it a moment.
      await new Promise((r) => setTimeout(r, 150));
    }
    await step("state after demand", {
      path: "/internal/v1/regions/state",
      headers: bearer,
    });
    const claim = await step("claim", {
      method: "POST",
      path: "/internal/v1/regions/claim",
      headers: bearer,
      body: "{}",
    });
    let lease = "none",
      cell = "none";
    try {
      ({ lease, cell } = JSON.parse(claim.body.toString()));
    } catch {}
    await step("claim again (leased)", {
      method: "POST",
      path: "/internal/v1/regions/claim",
      headers: bearer,
      body: "{}",
    });
    await step("complete wrong lease", {
      method: "POST",
      path: "/internal/v1/regions/complete",
      headers: bearer,
      body: JSON.stringify({
        lease: "nope",
        cell,
        key: "tiles/regions/6-10-10-b2.pmtiles",
        build: "b2",
      }),
    });
    await step("complete bad key", {
      method: "POST",
      path: "/internal/v1/regions/complete",
      headers: bearer,
      body: JSON.stringify({
        lease,
        cell,
        key: "tiles/regions/6-11-10-b2.pmtiles",
        build: "b2",
      }),
    });
    await step("complete missing archive", {
      method: "POST",
      path: "/internal/v1/regions/complete",
      headers: bearer,
      body: JSON.stringify({
        lease,
        cell,
        key: "tiles/regions/6-10-10-zz.pmtiles",
        build: "zz",
      }),
    });
    await step("complete ok", {
      method: "POST",
      path: "/internal/v1/regions/complete",
      headers: bearer,
      body: JSON.stringify({
        lease,
        cell,
        key: "tiles/regions/6-10-10-b2.pmtiles",
        build: "b2",
        upstream_url: "https://planet.example.test/p2.pmtiles",
      }),
    });
    await step("complete idempotent", {
      method: "POST",
      path: "/internal/v1/regions/complete",
      headers: bearer,
      body: JSON.stringify({
        lease,
        cell,
        key: "tiles/regions/6-10-10-b2.pmtiles",
        build: "b2",
      }),
    });
    await step("state after complete", {
      path: "/internal/v1/regions/state",
      headers: bearer,
    });
    await new Promise((r) => setTimeout(r, 300));
    for (const t of ["8/40/40", "6/10/10", "14/10240/10240", "7/20/20"]) {
      await step(`served ${t}`, {
        path: `/v1/tiles/${t}.mvt`,
        headers: origin,
      });
    }
    await step("tilejson", { path: "/v1/tiles.json" });
    // A failing build: claim a second cell and fail it.
    for (const t of ["8/48/48", "8/48/49", "8/49/48"]) {
      await step(`demand ${t}`, {
        path: `/v1/tiles/${t}.mvt`,
        headers: origin,
      });
      await new Promise((r) => setTimeout(r, 150));
    }
    const claim2 = await step("claim 2", {
      method: "POST",
      path: "/internal/v1/regions/claim",
      headers: bearer,
      body: "{}",
    });
    let lease2 = "none",
      cell2 = "none";
    try {
      ({ lease: lease2, cell: cell2 } = JSON.parse(claim2.body.toString()));
    } catch {}
    await step("fail", {
      method: "POST",
      path: "/internal/v1/regions/fail",
      headers: bearer,
      body: JSON.stringify({ lease: lease2, cell: cell2, error: "boom" }),
    });
    await step("fail again", {
      method: "POST",
      path: "/internal/v1/regions/fail",
      headers: bearer,
      body: JSON.stringify({ lease: lease2, cell: cell2, error: "boom" }),
    });
    await step("fail permanent", {
      method: "POST",
      path: "/internal/v1/regions/claim",
      headers: bearer,
      body: "{}",
    });
    await step("state end", {
      path: "/internal/v1/regions/state",
      headers: bearer,
    });
    results[label] = { out, leases: [lease, lease2] };
  }
  const scrub = (res, leases) => {
    let text = res.body.toString("utf8");
    for (const l of leases)
      if (l !== "none") text = text.replaceAll(l, "<lease>");
    // The cell's bbox comes from atan(sinh(..)): V8 and Rust's libm may differ in
    // the last digit (2e-14 degrees, about 2 nanometres), so compare to 9 places.
    text = text.replace(
      /"bbox":\[([^\]]*)\]/,
      (_, v) =>
        `"bbox":[${v
          .split(",")
          .map((n) => Number(n).toFixed(9))
          .join(",")}]`,
    );
    text = text
      .replace(/"built":\s*"[^"]*"/g, '"built":"<t>"')
      .replace(/"updated":\s*"[^"]*"/g, '"updated":"<t>"');
    return Buffer.from(text);
  };
  results.a.out.forEach((x, i) => {
    const y = results.b.out[i];
    compare(
      `scenario ${x.name}`,
      { ...x.res, body: scrub(x.res, results.a.leases) },
      { ...y.res, body: scrub(y.res, results.b.leases) },
    );
  });
  console.log(`scenario: ${results.a.out.length} steps`);
}

for (const s of shown) console.log(s);
console.log(`${total} comparisons, ${diffs} differ`);
process.exit(diffs ? 1 : 0);
