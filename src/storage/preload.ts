import type { Header } from "pmtiles";
import { CITIES, DESTINATIONS, HOME, type Place } from "./places";

export interface Coord {
  z: number;
  x: number;
  y: number;
}

/** Whole-area tiles down to here: what every map shows when zoomed out. */
const OVERVIEW_ZOOM = 5;
/** First zoom loaded per place; below it the overview already covers it. */
const PLACE_ZOOM = OVERVIEW_ZOOM + 1;
const CITY_ZOOM = 12;
const MAX_LAT = 85.0511;

/** A longitude and latitude as fractional tile coordinates at a zoom. */
function project(lon: number, lat: number, z: number): [number, number] {
  const n = 2 ** z;
  const clamped = Math.min(MAX_LAT, Math.max(-MAX_LAT, lat));
  const rad = (clamped * Math.PI) / 180;
  const x = ((lon + 180) / 360) * n;
  const y = ((1 - Math.asinh(Math.tan(rad)) / Math.PI) / 2) * n;
  const limit = n - 1e-9;
  return [Math.min(limit, Math.max(0, x)), Math.min(limit, Math.max(0, y))];
}

/** `across` by `across` tiles centred as closely as tiles allow on a place. */
function around([, lon, lat]: Place, z: number, across: number): Coord[] {
  const [fx, fy] = project(lon, lat, z);
  const from = (f: number) => Math.round(f - across / 2);
  const last = 2 ** z - 1;
  const out: Coord[] = [];
  for (let x = from(fx); x < from(fx) + across; x++) {
    for (let y = from(fy); y < from(fy) + across; y++) {
      if (x >= 0 && y >= 0 && x <= last && y <= last) out.push({ z, x, y });
    }
  }
  return out;
}

/** Every tile to load ahead of time for an archive, without repeats. */
export function preloadTiles(
  header: Pick<
    Header,
    "minZoom" | "maxZoom" | "minLon" | "minLat" | "maxLon" | "maxLat"
  >,
): Coord[] {
  const out = new Map<string, Coord>();
  const add = (coords: Coord[]) => {
    for (const c of coords) {
      if (c.z < header.minZoom || c.z > header.maxZoom) continue;
      out.set(`${c.z}/${c.x}/${c.y}`, c);
    }
  };
  for (let z = 0; z <= OVERVIEW_ZOOM; z++) {
    const [x0, y0] = project(header.minLon, header.maxLat, z);
    const [x1, y1] = project(header.maxLon, header.minLat, z);
    for (let x = Math.floor(x0); x <= Math.floor(x1); x++) {
      for (let y = Math.floor(y0); y <= Math.floor(y1); y++) {
        add([{ z, x, y }]);
      }
    }
  }
  for (const place of HOME) {
    for (let z = PLACE_ZOOM; z <= header.maxZoom; z++) add(around(place, z, 3));
  }
  for (const place of DESTINATIONS) {
    for (let z = PLACE_ZOOM; z <= CITY_ZOOM; z++) add(around(place, z, 3));
  }
  for (const place of CITIES) {
    for (let z = PLACE_ZOOM; z <= CITY_ZOOM; z++) add(around(place, z, 2));
  }
  return [...out.values()];
}
