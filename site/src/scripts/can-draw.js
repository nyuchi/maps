// MapLibre draws with WebGL 2. Where a browser has none (switched off, a very
// old phone, a test browser) its constructor fails and the page would stay
// empty with no word of why, so the pages ask first and say so.
export const CANNOT_DRAW =
  "This browser cannot draw the map. Update it, turn on graphics acceleration, or try another browser.";

export function canDraw() {
  try {
    const gl = document.createElement("canvas").getContext("webgl2");
    gl?.getExtension("WEBGL_lose_context")?.loseContext();
    return Boolean(gl);
  } catch {
    return false;
  }
}
