// The areas the archive is built to cover, from scripts/extract-regions.geojson
// (the file the extract is cut with), read at build time. Nothing is typed in
// by hand: change the file and the dashboard follows.
import { HEIGHT, WIDTH, mercator, place } from "./coverage-view.js";
import regionsText from "../../../scripts/extract-regions.geojson?raw";

interface Feature {
  properties: { name: string };
  geometry: { type: "Polygon"; coordinates: number[][][] };
}

export interface Area {
  name: string;
  /** west, south, east, north */
  bounds: [number, number, number, number];
  /** Exterior ring, [lng, lat] pairs. */
  ring: [number, number][];
}

const features = (JSON.parse(regionsText) as { features: Feature[] }).features;

export const AREAS: Area[] = features.map((f) => {
  const ring = f.geometry.coordinates[0] as [number, number][];
  const lngs = ring.map((p) => p[0]);
  const lats = ring.map((p) => p[1]);
  return {
    name: f.properties.name,
    bounds: [
      Math.min(...lngs),
      Math.min(...lats),
      Math.max(...lngs),
      Math.max(...lats),
    ],
    ring,
  };
});

/**
 * The areas' outlines on the Coverage card's map, in the map's own projection.
 * The extract cuts along straight lines on that projection too (src/refresh/
 * cover.ts), so an outline is exactly the line the stored tiles follow.
 */
export const OUTLINE = AREAS.map(
  (a) =>
    a.ring
      .map(([lng, lat], i) => {
        const [x, y] = place(...mercator(lng, lat));
        return `${i ? "L" : "M"}${x.toFixed(1)} ${y.toFixed(1)}`;
      })
      .join("") + "Z",
).join("");

/** Everything the drawing shows outside the outlines (an even-odd path). */
export const OUTSIDE = `M0 0H${WIDTH}V${HEIGHT}H0Z${OUTLINE}`;

export function formatBounds([w, s, e, n]: Area["bounds"]): string {
  const f = (v: number) => String(Math.round(v * 100) / 100);
  return `${f(w)}, ${f(s)} to ${f(e)}, ${f(n)}`;
}
