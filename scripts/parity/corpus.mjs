// The request corpus the parity harness replays against both implementations.
// Every entry is {name, method?, path, headers?, body?}. The corpus is the
// union of: every route in openapi/openapi.yaml, every validation branch in
// src/validate.ts, every status the handlers can produce, CORS, conditional
// requests, HEAD, wrong methods, origin auth, and the region protocol.

export const ORIGIN_OK = "https://weather.mukoko.com";
export const ORIGIN_BAD = "https://evil.example";

export function corpus({ sign, builderToken, authMode, prod = false }) {
  const c = [];
  const get = (path, headers = {}, name = path) =>
    c.push({ name, path, headers });
  const add = (r) => c.push(r);

  // Health, contract, dashboard.
  for (const p of [
    "/health",
    "/openapi.json",
    "/coverage.json",
    "/coverage",
    "/health/",
    "/nope",
    "/v1",
    "/v1/",
    "/v1/nope",
    "/favicon.png",
    "/favicon-dark.png",
    "/robots.txt",
    "/llms.txt",
  ])
    get(p);
  for (const p of [
    "/",
    "/explorer/",
    "/endpoints/",
    "/embed-builder/",
    "/docs/",
    "/status/",
    "/privacy/",
    "/embed/",
    "/explorer",
    "/endpoints",
    "/embed-builder",
    "/docs",
    "/status",
    "/privacy",
    "/embed",
    "/assets/missing.js",
    "/assets",
    "/assets/",
  ])
    get(p);
  get("/explorer?x=1");
  get("/explorer/?lang=sw");
  get("/embed/?style=dark&lang=sw");
  get("/embed/?center=31.05,-17.83");
  get("/embed/?style=%3Cx%3E&lang=EN");
  get("/embed/", { Origin: ORIGIN_OK });
  get("/openapi.json", { "If-None-Match": "*" });
  get("/coverage.json", { "If-None-Match": "*" });
  get("/coverage.json", { Origin: ORIGIN_BAD });

  // TileJSON.
  get("/v1/tiles.json");
  get("/v1/sources/basemap/tiles.json");
  get("/v1/sources/nope/tiles.json");
  get("/v1/sources/Basemap/tiles.json");
  get("/v1/tiles.json?x=1");
  get("/v1/tiles.json", { Origin: ORIGIN_OK });
  get("/v1/tiles.json", { Origin: ORIGIN_BAD });
  get("/v1/tiles.json", { Host: "other.example" }, "tiles.json other host");
  // Tiles: hits, empties, errors, validators.
  const tiles = [
    "0/0/0",
    "1/1/1",
    "2/2/2",
    "3/4/4",
    "4/9/9",
    "5/18/18",
    "6/37/36",
    "7/74/72",
    "8/148/144",
    "8/149/145",
    "9/297/289",
    "10/594/578",
    "12/2376/2312",
    "14/9505/9250",
    // inside the zoom range but not stored
    "1/0/0",
    "3/0/0",
    "9/0/0",
    "14/0/0",
    // out of the archive's zoom range
    "15/0/0",
    "16/1/1",
    "22/4194303/4194303",
    // invalid
    "23/0/0",
    "02/0/0",
    "0/00/0",
    "0/1/0",
    "1/2/0",
    "1/0/2",
    "-1/0/0",
    "a/0/0",
    "0/0/0",
    "9999999999/0/0",
  ];
  for (const t of tiles) {
    get(`/v1/tiles/${t}.mvt`);
    get(`/v1/sources/basemap/tiles/${t}.mvt`);
  }
  for (const ext of [
    "png",
    "jpg",
    "webp",
    "avif",
    "mlt",
    "pbf",
    "mvt.gz",
    "MVT",
    "",
  ])
    get(`/v1/tiles/2/2/2.${ext}`);
  get("/v1/tiles/2/2/2");
  get("/v1/tiles/2/2/2.mvt?v=1");
  get("/v1/tiles/2/2/2.mvt", { Origin: ORIGIN_OK });
  get("/v1/tiles/2/2/2.mvt", { Origin: ORIGIN_BAD });
  get(
    "/v1/tiles/2/2/2.mvt",
    { "Accept-Encoding": "identity" },
    "tile identity encoding",
  );
  get(
    "/v1/tiles/2/2/2.mvt",
    { "If-None-Match": "*" },
    "tile if-none-match star",
  );
  get(
    "/v1/tiles/2/2/2.mvt",
    { "If-None-Match": '"nope"' },
    "tile if-none-match other",
  );
  get("/v1/tiles/%32/2/2.mvt", {}, "tile percent-encoded zoom");
  get("/v1/tiles/2/2/2%2Emvt", {}, "tile percent-encoded dot");
  get("/v1/tiles/2%2F2/2/2.mvt", {}, "tile encoded slash");
  get("/v1/tiles/2/2/2.mvt/", {}, "tile trailing slash");
  get("/v1/sources/nope/tiles/2/2/2.mvt");

  // The picture sources: satellite is in the fixtures, terrain is not (503).
  for (const s of ["satellite", "terrain"]) {
    get(`/v1/sources/${s}/tiles.json`);
    for (const t of ["0/0/0.webp", "1/0/0.webp", "15/0/0.webp", "0/0/0.mvt"])
      get(`/v1/sources/${s}/tiles/${t}`);
  }

  // Styles.
  for (const n of [
    "light",
    "dark",
    "satellite",
    "terrain",
    "sepia",
    "Light",
    "light.png",
  ])
    get(`/v1/styles/${n}.json`);
  get("/v1/styles/light");
  for (const l of [
    "",
    "en",
    "sn",
    "ar",
    "he",
    "ja",
    "ko",
    "hi",
    "ru",
    "el",
    "fil",
    "zh",
    "e",
    "EN",
    "en-US",
    "abcd",
    "fa",
    "uk",
  ]) {
    get(`/v1/styles/light.json?lang=${l}`);
    get(`/v1/styles/dark.json?lang=${l}`);
  }
  get("/v1/styles/light.json?lang=sn&lang=ar");
  get("/v1/styles/light.json?other=1");
  get("/v1/styles/light.json", { "If-None-Match": "*" });
  get("/v1/styles/light.json", { Origin: ORIGIN_OK });

  // Fonts.
  for (const p of [
    "Noto%20Sans%20Regular/0-255.pbf",
    "Noto%20Sans%20Regular/256-511.pbf",
    "Noto%20Sans%20Regular/512-767.pbf",
    "Noto%20Sans%20Italic/0-255.pbf",
    "Missing%20Font/0-255.pbf",
    "Missing%20Font,Noto%20Sans%20Regular/0-255.pbf",
    "Missing%20Font%2CNoto%20Sans%20Regular/0-255.pbf",
    "Noto%20Sans%20Regular,Noto%20Sans%20Italic/0-255.pbf",
    "a,b,c,d,e/0-255.pbf",
    "a,,b/0-255.pbf",
    "..%2Fx/0-255.pbf",
    "Noto%20Sans%20Regular/255-0.pbf",
    "Noto%20Sans%20Regular/0-255.png",
    "Noto%20Sans%20Regular/0-123456.pbf",
    "%20Noto/0-255.pbf",
    "Noto%20Sans%20Regular/0-255",
  ])
    get(`/v1/fonts/${p}`);
  get(
    "/v1/fonts/Noto%20Sans%20Regular/0-255.pbf",
    { "If-None-Match": "*" },
    "font if-none-match star",
  );
  get("/v1/fonts/Noto Sans Regular/0-255.pbf", {}, "font raw spaces");

  // Sprites.
  for (const p of [
    "light.json",
    "light.png",
    "light@2x.json",
    "light@2x.png",
    "dark.json",
    "dark.png",
    "missing.json",
    "light@3x.png",
    "light.gif",
    "Light.json",
    "light",
  ])
    get(`/v1/sprites/${p}`);
  get(
    "/v1/sprites/light.json",
    { "If-None-Match": "*" },
    "sprite if-none-match star",
  );

  // CORS, methods, HEAD.
  add({
    name: "preflight allowed",
    method: "OPTIONS",
    path: "/v1/tiles/2/2/2.mvt",
    headers: {
      Origin: ORIGIN_OK,
      "Access-Control-Request-Method": "GET",
      "Access-Control-Request-Headers": "if-none-match",
    },
  });
  add({
    name: "preflight any origin",
    method: "OPTIONS",
    path: "/v1/tiles/2/2/2.mvt",
    headers: { Origin: ORIGIN_BAD },
  });
  add({ name: "preflight no origin", method: "OPTIONS", path: "/health" });
  add({
    name: "preflight any path",
    method: "OPTIONS",
    path: "/nope",
    headers: { Origin: ORIGIN_OK },
  });
  for (const m of ["POST", "PUT", "DELETE", "PATCH"]) {
    add({ name: `${m} tile`, method: m, path: "/v1/tiles/2/2/2.mvt" });
    add({ name: `${m} health`, method: m, path: "/health" });
  }
  for (const p of [
    "/health",
    "/v1/tiles.json",
    "/v1/tiles/2/2/2.mvt",
    "/v1/styles/light.json",
    "/v1/sprites/light.json",
    "/",
    "/openapi.json",
  ]) {
    add({ name: `HEAD ${p}`, method: "HEAD", path: p });
  }

  // Origin auth (log or enforce mode, same corpus, different expectations).
  const t = "/v1/tiles/2/2/2.mvt";
  if (sign) {
    add({
      name: "auth valid",
      path: t,
      headers: { "X-Nyuchi-Origin": sign("GET", t, { fresh: true }) },
    });
    add({
      name: "auth bad signature",
      path: t,
      headers: { "X-Nyuchi-Origin": sign("GET", t, { tamper: true }) },
    });
    add({
      name: "auth expired",
      path: t,
      headers: { "X-Nyuchi-Origin": sign("GET", t, { age: 3600 }) },
    });
    add({
      name: "auth unknown kid",
      path: t,
      headers: { "X-Nyuchi-Origin": sign("GET", t, { kid: "zz" }) },
    });
    add({
      name: "auth wrong target",
      path: t,
      headers: { "X-Nyuchi-Origin": sign("GET", "/v1/tiles/2/2/3.mvt") },
    });
    add({
      name: "auth malformed",
      path: t,
      headers: { "X-Nyuchi-Origin": "garbage" },
    });
    add({
      name: "auth on health (not /v1)",
      path: "/health",
      headers: { "X-Nyuchi-Origin": "garbage" },
    });
    add({
      name: "auth on styles",
      path: "/v1/styles/light.json?lang=sn",
      headers: {
        "X-Nyuchi-Origin": sign("GET", "/v1/styles/light.json?lang=sn"),
      },
    });
    add({
      name: "auth on 404",
      path: "/v1/nope",
      headers: { "X-Nyuchi-Origin": sign("GET", "/v1/nope") },
    });
    add({ name: "auth on /v1", path: "/v1", headers: {} });
  }
  get("/v1/tiles/2/2/2.mvt", {}, "auth missing");

  // On-demand regions: tiles in cells the primary archive does not cover.
  // 6/33/34 has a region; 6/10/10 and 6/0/0 have nothing.
  for (const tl of [
    "6/33/34",
    "7/66/68",
    "8/132/136",
    "9/264/272",
    "12/2112/2176",
    "14/8448/8704",
    "8/133/137",
    "14/8449/8704",
    "6/10/10",
    "8/40/40",
    "6/0/0",
    "5/16/17",
    "15/0/0",
  ]) {
    // With an allowed Origin these record demand in the ledger: never against production.
    get(
      `/v1/tiles/${tl}.mvt`,
      prod ? {} : { Origin: ORIGIN_OK },
      `region ${tl} origin`,
    );
    get(`/v1/tiles/${tl}.mvt`, {}, `region ${tl} no origin`);
  }
  get("/v1/tiles/8/132/136.mvt", {
    Origin: ORIGIN_OK,
    "If-None-Match": '"nope"',
  });
  get(
    "/v1/tiles/8/132/136.mvt",
    { "Sec-Fetch-Site": "same-origin" },
    "region same-origin fetch",
  );

  if (prod) {
    // Real tiles: places in the two covered areas, every zoom the archive holds.
    const places = [
      [31.05, -17.83],
      [36.82, -1.29],
      [3.38, 6.52],
      [18.42, -33.92],
      [31.24, 30.04],
      [106.85, -6.21],
      [120.98, 14.6],
      [100.5, 13.75],
      [105.85, 21.03],
      [103.82, 1.35],
      [-0.19, 5.6],
      [32.58, 0.35],
      [28.28, -15.42],
      [-17.44, 14.69],
      [39.27, -6.8],
      [47.52, -18.88],
      [13.23, -8.84],
      [32.56, 15.5],
    ];
    const xy = (lon, lat, z) => {
      const n = 2 ** z,
        r = (lat * Math.PI) / 180;
      return [
        Math.floor(((lon + 180) / 360) * n),
        Math.floor(
          ((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * n,
        ),
      ];
    };
    for (const [lon, lat] of places) {
      for (const z of [0, 2, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]) {
        const [x, y] = xy(lon, lat, z);
        get(
          `/v1/tiles/${z}/${x}/${y}.mvt`,
          {},
          `real tile ${z}/${x}/${y} (${lon},${lat})`,
        );
      }
    }
    for (const f of [
      "Noto%20Sans%20Regular/0-255.pbf",
      "Noto%20Sans%20Regular/256-511.pbf",
      "Noto%20Sans%20Italic/0-255.pbf",
      "Noto%20Sans%20Medium/0-255.pbf",
    ])
      get(`/v1/fonts/${f}`, {}, `real font ${f}`);
    for (const n of ["light", "dark"])
      for (const x of ["json", "png"])
        for (const r of ["", "@2x"])
          get(`/v1/sprites/${n}${r}.${x}`, {}, `real sprite ${n}${r}.${x}`);
    return c;
  }

  // The region builder's protocol.
  const bearer = builderToken
    ? { Authorization: `Bearer ${builderToken}` }
    : {};
  add({
    name: "builder no token",
    method: "POST",
    path: "/internal/v1/regions/claim",
    headers: {},
    body: "{}",
  });
  add({
    name: "builder wrong token",
    method: "POST",
    path: "/internal/v1/regions/claim",
    headers: { Authorization: "Bearer wrong" },
    body: "{}",
  });
  add({
    name: "builder state",
    path: "/internal/v1/regions/state",
    headers: bearer,
  });
  add({
    name: "builder state post",
    method: "POST",
    path: "/internal/v1/regions/state",
    headers: bearer,
    body: "{}",
  });
  add({
    name: "builder unknown",
    path: "/internal/v1/regions/other",
    headers: bearer,
  });
  add({
    name: "builder claim bad body",
    method: "POST",
    path: "/internal/v1/regions/claim",
    headers: bearer,
    body: "not json",
  });
  add({
    name: "builder claim empty queue",
    method: "POST",
    path: "/internal/v1/regions/claim",
    headers: bearer,
    body: "{}",
  });
  add({
    name: "builder complete bad",
    method: "POST",
    path: "/internal/v1/regions/complete",
    headers: bearer,
    body: "{}",
  });
  add({
    name: "builder complete bad cell",
    method: "POST",
    path: "/internal/v1/regions/complete",
    headers: bearer,
    body: JSON.stringify({ lease: "x", cell: "6/99/99", key: "k" }),
  });
  add({
    name: "builder complete unknown cell",
    method: "POST",
    path: "/internal/v1/regions/complete",
    headers: bearer,
    body: JSON.stringify({
      lease: "x",
      cell: "6/1/1",
      key: "tiles/regions/6-1-1-b.pmtiles",
    }),
  });
  add({
    name: "builder fail bad",
    method: "POST",
    path: "/internal/v1/regions/fail",
    headers: bearer,
    body: "{}",
  });
  add({
    name: "builder fail unknown lease",
    method: "POST",
    path: "/internal/v1/regions/fail",
    headers: bearer,
    body: JSON.stringify({ lease: "x", cell: "6/1/1" }),
  });
  add({
    name: "builder rearm bad",
    method: "POST",
    path: "/internal/v1/regions/rearm",
    headers: bearer,
    body: JSON.stringify({ cell: "nope" }),
  });
  add({
    name: "builder rearm not dead",
    method: "POST",
    path: "/internal/v1/regions/rearm",
    headers: bearer,
    body: JSON.stringify({ cell: "6/10/10" }),
  });
  return c;
}
