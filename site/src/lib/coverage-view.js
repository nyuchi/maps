// The part of the world the Coverage card shows, in Web Mercator like the map
// itself. scripts/gen-coverage-map.mjs draws the picture with these functions
// and lib/coverage.ts and scripts/overview.js draw the areas with them, so they
// always line up. It is the whole inhabited world, because an area can be added
// anywhere.

const WEST = -170;
const EAST = 180;
const NORTH = 70;
const SOUTH = -56;

/**
 * Longitude and latitude to the unit square, x east and y south.
 *
 * @param {number} lng
 * @param {number} lat
 * @returns {[number, number]}
 */
export function mercator(lng, lat) {
  const r = (lat * Math.PI) / 180;
  return [
    (lng + 180) / 360,
    (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2,
  ];
}

const [left, top] = mercator(WEST, NORTH);
const [right, bottom] = mercator(EAST, SOUTH);

/** The view in the unit square. */
export const VIEW = { left, top, right, bottom };

/** The drawing's size, in its own units. */
export const WIDTH = 800;
const scale = WIDTH / (right - left);
export const HEIGHT = Math.round((bottom - top) * scale);

/**
 * A point of the unit square, on the drawing.
 *
 * @param {number} x
 * @param {number} y
 * @returns {[number, number]}
 */
export const place = (x, y) => [(x - left) * scale, (y - top) * scale];

/**
 * A map tile ("6/30/24") as a box on the drawing, or null for anything else.
 *
 * @param {unknown} tile
 * @returns {{ x: number, y: number, width: number, height: number } | null}
 */
export function tileBox(tile) {
  const m = /^(\d{1,2})\/(\d{1,5})\/(\d{1,5})$/.exec(String(tile));
  if (!m) return null;
  const n = 2 ** Number(m[1]);
  const [x, y] = place(Number(m[2]) / n, Number(m[3]) / n);
  return { x, y, width: scale / n, height: scale / n };
}
