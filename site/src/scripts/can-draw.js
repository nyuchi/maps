// MapLibre draws with WebGL 2. Where a browser has none (switched off, a very
// old phone, a test browser) its constructor fails and the page would stay
// empty with no word of why, so the pages ask first and say so, with the place
// in words.
export const CANNOT_DRAW =
  "This browser cannot draw the map. Update it, turn on graphics acceleration, or try another browser.";

/** A point in words, latitude first, as the Explorer's readout has it. */
const words = ({ lng, lat }) => `${lat}, ${lng}`;
const MAX_IN_WORDS = 5;

/**
 * The place in words, for a map that cannot start: its label, then its pins or,
 * with none, its centre. Empty when the address names no place.
 */
export function placeInWords({ label = "", centre = null, markers = [] }) {
  const points = markers.length ? markers : centre ? [centre] : [];
  if (!points.length) return label;
  const shown = points.slice(0, MAX_IN_WORDS).map(words).join("; ");
  const more = points.length - MAX_IN_WORDS;
  const place = `${markers.length ? "Marked at" : "Centred on"} ${shown}${more > 0 ? ` and ${more} more` : ""} (latitude, longitude).`;
  return label ? `${label}. ${place}` : place;
}

export function canDraw() {
  try {
    const gl = document.createElement("canvas").getContext("webgl2");
    gl?.getExtension("WEBGL_lose_context")?.loseContext();
    return Boolean(gl);
  } catch {
    return false;
  }
}
