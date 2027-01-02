// Overview: live service facts, read from this service's own /health, TileJSON
// and /coverage.json. Nothing here is invented: when a read fails the page says so and
// shows "Not available", never a zero.
import {
  creditItems,
  formatBounds,
  formatCentre,
  formatName,
  getJson,
  renderCredits,
  tileExtension,
} from "./tilejson.js";
import { tileBox } from "../lib/coverage-view.js";

function tile(label) {
  for (const t of document.querySelectorAll('[data-slot="stat-tile"]')) {
    if (t.querySelector("dt")?.textContent.trim().startsWith(label)) return t;
  }
  return null;
}
function setTile(label, value, note) {
  const t = tile(label);
  if (!t) return;
  const v = t.querySelector("dd > span");
  if (v) v.textContent = value;
  const n = t.querySelectorAll("dd > span")[1];
  if (n && note !== undefined) n.textContent = note;
}
function setFact(key, value) {
  const el = document.querySelector(`[data-fact="${key}"]`);
  if (el) el.textContent = value ?? "Not stated";
}

async function health() {
  try {
    const h = await getJson("/health");
    if (h.status === "ok")
      setTile("Service", "Operational", "Answered /health just now");
    else
      setTile(
        "Service",
        "Degraded",
        `/health says: ${String(h.status).slice(0, 40)}`,
      );
  } catch (error) {
    setTile(
      "Service",
      "Unavailable",
      `/health did not answer (${error.message})`,
    );
  }
}

async function tilejson() {
  try {
    const tj = await getJson("/v1/tiles.json");
    const ext = tileExtension(tj);
    setTile(
      "Zoom levels",
      `${tj.minzoom} to ${tj.maxzoom}`,
      "From the TileJSON",
    );
    setTile(
      "Tile format",
      formatName(ext),
      tj.vector_layers
        ? `${tj.vector_layers.length} layers`
        : "From the TileJSON",
    );
    setTile(
      "Coverage",
      formatBounds(tj.bounds) ?? "Not stated",
      "West, south to east, north",
    );
    setFact("name", tj.name);
    setFact("version", tj.tilejson);
    setFact("scheme", tj.scheme);
    setFact("bounds", formatBounds(tj.bounds));
    setFact("centre", formatCentre(tj.center));
    setFact("template", Array.isArray(tj.tiles) ? tj.tiles[0] : null);
    // Under the coverage map and in the list of facts.
    for (const list of document.querySelectorAll('[data-fact="credits"]'))
      renderCredits(list, creditItems(tj.attribution));
    document.getElementById("facts")?.removeAttribute("aria-busy");
  } catch (error) {
    for (const label of ["Zoom levels", "Tile format", "Coverage"]) {
      setTile(
        label,
        "Not available",
        `The TileJSON did not load (${error.message})`,
      );
    }
    for (const el of document.querySelectorAll("[data-fact]"))
      el.textContent = "Not available";
  }
}

/** An area with less than this holds open sea and little else: not shown. */
const LAND_BYTES = 1e6;

/** "2026-12-27" in the reader's own words, whatever their time zone. */
function day(date) {
  const at = new Date(`${date}T00:00:00Z`);
  return Number.isNaN(at.getTime())
    ? null
    : at.toLocaleDateString(undefined, {
        day: "numeric",
        month: "short",
        year: "numeric",
        timeZone: "UTC",
      });
}

function drawArea(parent, box) {
  const rect = document.createElementNS("http://www.w3.org/2000/svg", "rect");
  for (const [name, value] of Object.entries(box))
    rect.setAttribute(name, value.toFixed(1));
  parent?.append(rect);
}

// The Coverage card: when the stored map data dates from, and the areas added
// since the page was built. The main areas are drawn without this.
async function coverage() {
  const at = (name) => document.querySelectorAll(`[data-coverage="${name}"]`);
  try {
    const { main, added } = await getJson("/coverage.json");
    for (const el of at("main-date"))
      el.textContent = day(main.build) ?? "Not stated";

    const areas = added.filter((a) => a.bytes >= LAND_BYTES && tileBox(a.tile));
    if (areas.length === 0) return;
    for (const area of areas) {
      for (const name of ["stored", "edges"])
        drawArea(at(name)[0], tileBox(area.tile));
    }
    const count =
      areas.length === 1 ? "1 smaller area" : `${areas.length} smaller areas`;
    const row = at("added")[0];
    const dates = areas.map((a) => a.build).filter(Boolean);
    dates.sort();
    const ends = [...new Set([day(dates[0]), day(dates.at(-1))])];
    row.querySelector("th").textContent = count;
    row.querySelector("td").textContent = dates.length
      ? ends.join(" to ")
      : "Not stated";
    row.hidden = false;
    const map = at("edges")[0].closest("svg");
    map.setAttribute(
      "aria-label",
      map.getAttribute("aria-label").replace(/\.$/, `, and ${count}.`),
    );
  } catch {
    for (const el of at("main-date")) el.textContent = "Not available";
  }
}

health();
tilejson();
coverage();
