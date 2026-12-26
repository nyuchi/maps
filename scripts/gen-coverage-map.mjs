// Draws the map under the areas on the dashboard's Coverage card, from this
// service's own tiles in its own published colours, and writes it to
// site/src/assets/coverage-{light,dark}.svg. Those files are committed and the
// site build only copies them, so it needs no network.
//
// Run it again after a change to the styles or to the view in
// site/src/lib/coverage-view.js. A weekly refresh does not need it: coasts and
// borders do not move at this size.
//
//   node scripts/gen-coverage-map.mjs [origin]
//
// Node built-ins only.

import { mkdirSync, writeFileSync } from "node:fs";
import { HEIGHT, VIEW, WIDTH, place } from "../site/src/lib/coverage-view.js";

const ORIGIN = process.argv[2] ?? "https://maps.nyuchi.com";
const ZOOM = 3;
const LAYERS = ["landcover", "water", "boundaries"];

/**
 * How closely the drawing follows the tiles, in its own units: the card is at
 * most about as wide as the drawing. `smallest` is an area; smaller shapes are
 * left out. Land cover is a soft background, so it is kept much coarser.
 */
const COAST = { tolerance: 0.3, smallest: 1 };
const COVER = { tolerance: 1.5, smallest: 20 };

// ---- A Mapbox Vector Tile reader, only as much as these layers need ----------

function reader(buf) {
  let p = 0;
  const varint = () => {
    let v = 0;
    let shift = 1;
    let b;
    do {
      b = buf[p++];
      v += (b & 127) * shift;
      shift *= 128;
    } while (b > 127);
    return v;
  };
  const text = new TextDecoder();
  return {
    fields(visit) {
      while (p < buf.length) {
        const key = varint();
        const wire = key & 7;
        if (wire === 0) visit(key >> 3, varint());
        else if (wire === 2) {
          const n = varint();
          visit(key >> 3, buf.subarray(p, (p += n)));
        } else p += wire === 1 ? 8 : 4;
      }
    },
    packed() {
      const out = [];
      while (p < buf.length) out.push(varint());
      return out;
    },
    text: () => text.decode(buf),
  };
}
const zigzag = (n) => (n % 2 ? -(n + 1) / 2 : n / 2);
const str = (b) => reader(b).text();

function decode(buf) {
  const layers = {};
  reader(buf).fields((tag, body) => {
    if (tag !== 3) return;
    const layer = { name: "", extent: 4096, keys: [], values: [], raw: [] };
    reader(body).fields((t, v) => {
      if (t === 1) layer.name = str(v);
      else if (t === 2) layer.raw.push(v);
      else if (t === 3) layer.keys.push(str(v));
      else if (t === 4) {
        let value = null;
        // Text, or a whole number (6 is the zigzag form); nothing else is used.
        reader(v).fields((kind, x) => {
          value = kind === 1 ? str(x) : kind === 6 ? zigzag(x) : x;
        });
        layer.values.push(value);
      } else if (t === 5) layer.extent = v;
    });
    if (LAYERS.includes(layer.name)) {
      layers[layer.name] = layer.raw.map((f) => feature(f, layer));
    }
  });
  return layers;
}

function feature(raw, layer) {
  const props = {};
  let type = 0;
  let commands = [];
  reader(raw).fields((t, v) => {
    if (t === 2) {
      const tags = reader(v).packed();
      for (let i = 0; i < tags.length; i += 2)
        props[layer.keys[tags[i]]] = layer.values[tags[i + 1]];
    } else if (t === 3) type = v;
    else if (t === 4) commands = reader(v).packed();
  });
  const lines = [];
  let x = 0;
  let y = 0;
  for (let i = 0; i < commands.length;) {
    const op = commands[i] & 7;
    const count = commands[i++] >> 3;
    if (op === 7) continue;
    for (let k = 0; k < count; k++) {
      x += zigzag(commands[i++]);
      y += zigzag(commands[i++]);
      if (op === 1) lines.push([]);
      lines.at(-1).push([x / layer.extent, y / layer.extent]);
    }
  }
  return { type, props, lines };
}

// ---- Geometry: clip to the drawing, simplify, write a path --------------------

/** Sutherland-Hodgman against the drawing's rectangle, a little enlarged. */
function clip(ring) {
  const m = 4;
  const sides = [
    [0, -m, 1],
    [0, WIDTH + m, -1],
    [1, -m, 1],
    [1, HEIGHT + m, -1],
  ];
  let out = ring;
  for (const [axis, at, sign] of sides) {
    const input = out;
    out = [];
    for (let i = 0; i < input.length; i++) {
      const a = input[i];
      const b = input[(i + 1) % input.length];
      const inA = (a[axis] - at) * sign >= 0;
      const inB = (b[axis] - at) * sign >= 0;
      if (inA) out.push(a);
      if (inA !== inB) {
        const t = (at - a[axis]) / (b[axis] - a[axis]);
        out.push([a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])]);
      }
    }
  }
  return out;
}

/** Douglas-Peucker. */
function simplify(points, tolerance) {
  const keep = new Uint8Array(points.length);
  keep[0] = keep[points.length - 1] = 1;
  const stack = [[0, points.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    const [ax, ay] = points[a];
    const dx = points[b][0] - ax;
    const dy = points[b][1] - ay;
    const len = dx * dx + dy * dy;
    let worst = tolerance * tolerance;
    let at = 0;
    for (let i = a + 1; i < b; i++) {
      const px = points[i][0] - ax;
      const py = points[i][1] - ay;
      const t = len ? Math.min(1, Math.max(0, (px * dx + py * dy) / len)) : 0;
      const d = (px - t * dx) ** 2 + (py - t * dy) ** 2;
      if (d > worst) [worst, at] = [d, i];
    }
    if (at) {
      keep[at] = 1;
      stack.push([a, at], [at, b]);
    }
  }
  return points.filter((_, i) => keep[i]);
}

const area = (ring) =>
  Math.abs(
    ring.reduce((sum, [x, y], i) => {
      const [nx, ny] = ring[(i + 1) % ring.length];
      return sum + x * ny - nx * y;
    }, 0) / 2,
  );

/** Relative path data with one decimal: short, and exact to a tenth. */
function pathOf(points, close) {
  const at = points.map(([x, y]) => [Math.round(x * 10), Math.round(y * 10)]);
  const n = (v) => String(v / 10).replace(/^(-?)0\./, "$1.");
  const pair = ([x, y]) => `${n(x)}${y < 0 ? "" : " "}${n(y)}`;
  let d = `M${pair(at[0])}l`;
  for (let i = 1; i < at.length; i++) {
    const s = pair([at[i][0] - at[i - 1][0], at[i][1] - at[i - 1][1]]);
    d += i > 1 && !s.startsWith("-") ? ` ${s}` : s;
  }
  return close ? `${d}z` : d;
}

const visible = ([x, y]) => x > -4 && y > -4 && x < WIDTH + 4 && y < HEIGHT + 4;

/** "rgba(210, 239, 207, 1)" or "#80deea", as the style has it -> "#d2efcf" */
function hex(colour) {
  const parts = /^rgba?\((\d+), (\d+), (\d+)(?:, 1)?\)$/.exec(colour);
  if (!parts && !/^#[0-9a-f]{6}$/.test(colour))
    throw new Error(`cannot use the colour ${colour}`);
  return parts
    ? `#${parts
        .slice(1)
        .map((v) => Number(v).toString(16).padStart(2, "0"))
        .join("")}`
    : colour;
}

// ---- Read the tiles -----------------------------------------------------------

const n = 2 ** ZOOM;
/** "border", "water" or "land:<kind>" -> path data */
const paths = new Map();
const add = (key, d) => paths.set(key, (paths.get(key) ?? "") + d);

function draw(layer, feature, onDrawing) {
  if (layer === "boundaries") {
    // The style's own test for a country border.
    if (feature.type !== 2 || !(feature.props.kind_detail <= 2)) return;
    for (const line of feature.lines) {
      const points = line.map(onDrawing);
      if (points.length < 2 || !points.some(visible)) continue;
      add("border", pathOf(simplify(points, COAST.tolerance), false));
    }
    return;
  }
  if (feature.type !== 3) return;
  const water = layer === "water";
  const { tolerance, smallest } = water ? COAST : COVER;
  for (const line of feature.lines) {
    const ring = clip(line.map(onDrawing));
    if (ring.length < 3 || area(ring) < smallest) continue;
    const points = simplify([...ring, ring[0]], tolerance).slice(0, -1);
    if (points.length < 3) continue;
    add(water ? "water" : `land:${feature.props.kind}`, pathOf(points, true));
  }
}

for (let ty = Math.floor(VIEW.top * n); ty < VIEW.bottom * n; ty++) {
  for (let tx = Math.floor(VIEW.left * n); tx < VIEW.right * n; tx++) {
    const url = `${ORIGIN}/v1/tiles/${ZOOM}/${tx}/${ty}.mvt`;
    const res = await fetch(url);
    if (res.status !== 200) throw new Error(`${url} answered ${res.status}`);
    const tile = decode(new Uint8Array(await res.arrayBuffer()));
    for (const [layer, features] of Object.entries(tile)) {
      for (const f of features) {
        draw(layer, f, ([x, y]) => place((tx + x) / n, (ty + y) / n));
      }
    }
  }
}

// ---- Paint it in the published colours ----------------------------------------

const out = new URL("../site/src/assets/", import.meta.url);
mkdirSync(out, { recursive: true });
for (const theme of ["light", "dark"]) {
  const res = await fetch(`${ORIGIN}/v1/styles/${theme}.json`);
  if (!res.ok) throw new Error(`style ${theme} answered ${res.status}`);
  const { layers } = await res.json();
  const paint = (id, prop) => {
    const value = layers.find((l) => l.id === id)?.paint?.[prop];
    if (value === undefined) throw new Error(`${theme}: no ${id} ${prop}`);
    return value;
  };
  // ["match", ["get", "kind"], kind, colour, ..., colour of any other kind]
  const cover = paint("landcover", "fill-color");
  const coverColour = (kind) => {
    const i = cover.indexOf(kind, 2);
    return i < 0 ? cover.at(-1) : cover[i + 1];
  };
  const fills = [...paths]
    .filter(([key]) => key.startsWith("land:"))
    .map(
      ([key, d]) => `<path fill="${hex(coverColour(key.slice(5)))}" d="${d}"/>`,
    );
  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}" viewBox="0 0 ${WIDTH} ${HEIGHT}">`,
    `<path fill="${hex(paint("earth", "fill-color"))}" d="M0 0h${WIDTH}v${HEIGHT}H0z"/>`,
    ...fills,
    `<path fill="${hex(paint("water", "fill-color"))}" d="${paths.get("water")}"/>`,
    `<path fill="none" stroke="${hex(paint("boundaries_country", "line-color"))}" stroke-width=".7" stroke-linejoin="round" d="${paths.get("border")}"/>`,
    "</svg>\n",
  ].join("");
  writeFileSync(new URL(`coverage-${theme}.svg`, out), svg);
  console.log(`coverage-${theme}.svg ${svg.length} bytes`);
}
