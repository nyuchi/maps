// Generates (or with --check, verifies) the golden files the Rust origin
// embeds, from the TypeScript implementation's own dependencies:
//
//   rust/crates/maps-core/golden/styles/<style>.<class>.json   style templates
//   rust/crates/maps-core/golden/styles/classes.json            lang -> class
//   rust/crates/maps-core/golden/openapi.json                   /openapi.json body
//
// A style is a pure function of (name, base URL, lang). The Protomaps library
// puts the language only in `name:<lang>` strings, and chooses a different
// expression per script, so a style is stored once per behaviour class with
// two placeholders. The generator proves, for EVERY 2 and 3 letter language
// code, that the template of the code's class reproduces the library's output
// byte for byte (a full check takes about a minute).
//
//   node scripts/gen-rust-golden.mjs            write the files
//   node scripts/gen-rust-golden.mjs --check    fail if they are stale
//   node scripts/gen-rust-golden.mjs --all      also prove every language code

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  language_script_pairs,
  layers,
  namedFlavor,
} from "@protomaps/basemaps";
import { parse as parseYaml } from "yaml";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const out = join(root, "rust/crates/maps-core/golden");
const check = process.argv.includes("--check");
const all = process.argv.includes("--all");

const BASE = "@@BASE@@";
const LANG = "@@LANG@@";
const STYLES = ["light", "dark"];

/** Exactly what src/styles.ts builds, then JSON.stringify'd as jsonResponse does. */
function style(name, base, lang) {
  return JSON.stringify({
    version: 8,
    name: `Nyuchi basemap ${name}`,
    sources: { protomaps: { type: "vector", url: `${base}/v1/tiles.json` } },
    glyphs: `${base}/v1/fonts/{fontstack}/{range}.pbf`,
    sprite: `${base}/v1/sprites/${name}`,
    layers: layers("protomaps", namedFlavor(name), { lang }),
  });
}

const template = (name, lang) =>
  style(name, BASE, lang).replaceAll(`name:${lang}"`, `name:${LANG}"`);

// Behaviour classes: the languages the library knows by script, each distinct
// template, and "default" for every other code.
const probe = (lang) =>
  STYLES.map((n) =>
    createHash("sha256").update(template(n, lang)).digest("hex"),
  ).join("");
const classOf = new Map(); // lang -> class name
const classes = new Map(); // signature -> {name, lang}
const defaultSig = probe("zzz");
classes.set(defaultSig, { name: "default", lang: "zzz" });
const known = [
  ...new Set([...language_script_pairs.map((p) => p.lang), "ja", "en"]),
].sort();
for (const lang of known) {
  const sig = probe(lang);
  if (!classes.has(sig)) classes.set(sig, { name: lang, lang });
  const name = classes.get(sig).name;
  if (name !== "default") classOf.set(lang, name);
}

const files = new Map();
for (const { name, lang } of classes.values()) {
  for (const s of STYLES) {
    files.set(`styles/${s}.${name}.json`, template(s, lang));
  }
}
const classTable = {
  default: "default",
  langs: Object.fromEntries(
    [...classOf.entries()].sort(([a], [b]) => a.localeCompare(b)),
  ),
};
files.set("styles/classes.json", JSON.stringify(classTable, null, 2) + "\n");

const openapi = parseYaml(
  readFileSync(join(root, "openapi/openapi.yaml"), "utf8"),
);
files.set("openapi.json", JSON.stringify(openapi));

if (all) {
  const letters = "abcdefghijklmnopqrstuvwxyz";
  const sample = ["https://maps.nyuchi.com", "http://localhost:8787"];
  const render = (name, base, lang) =>
    files
      .get(`styles/${name}.${classOf.get(lang) ?? "default"}.json`)
      .replaceAll(BASE, base)
      .replaceAll(LANG, lang);
  let n = 0;
  const langs = [];
  for (const a of letters)
    for (const b of letters) {
      langs.push(a + b);
      for (const c of letters) langs.push(a + b + c);
    }
  for (const lang of langs) {
    for (const s of STYLES) {
      const base = sample[n++ % sample.length];
      if (render(s, base, lang) !== style(s, base, lang)) {
        console.error(`MISMATCH style=${s} lang=${lang}`);
        process.exit(1);
      }
    }
  }
  console.log(`proved ${n} styles (every 2 and 3 letter code, both styles)`);
}

let stale = 0;
for (const [rel, body] of files) {
  const path = join(out, rel);
  if (check) {
    if (!existsSync(path) || readFileSync(path, "utf8") !== body) {
      console.error(`stale: ${rel}`);
      stale++;
    }
  } else {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, body);
  }
}
if (stale) process.exit(1);
console.log(`${check ? "checked" : "wrote"} ${files.size} files`);
