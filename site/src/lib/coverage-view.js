// The part of the world the Coverage card shows, in Web Mercator like the map
// itself. scripts/gen-coverage-map.mjs draws the picture with these functions
// and lib/coverage.ts draws the outlines with them, so the two always line up.

const WEST = -34;
const EAST = 150;
const NORTH = 46;
const SOUTH = -42;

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
