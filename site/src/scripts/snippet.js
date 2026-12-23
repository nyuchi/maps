// What the Embed builder writes, with no page and no map in it, so the tests can
// run it (test/builder.test.ts): reading a place, the embed address, and the
// iframe and script snippets. The address format is the one sites already use
// (`center`, `zoom`, `markers`, longitude first); this file must not change it.

export const MAX_MARKERS = 50;

/** Before a place is marked, the map shows the whole of Zimbabwe. */
export const START = { lng: 29.2, lat: -19, zoom: 5.5 };

/** How close the finished map opens on a marked place: a few streets. */
export const PLACE_ZOOM = 15;

/** At this zoom and closer, a fingertip covers a building or two, not a suburb. */
export const EXACT_ZOOM = 15;

export const num = (value, min, max) => {
  const text = String(value ?? "").trim();
  const n = Number(text);
  return text !== "" && Number.isFinite(n) && n >= min && n <= max ? n : null;
};

const esc = (text) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;");

const plain = (params) =>
  params.toString().replaceAll("%2C", ",").replaceAll("%7C", "|");

/**
 * A place as { lng, lat }, or null when either number is missing or outside the
 * map. Five decimals is about a metre: finer than a finger or a phone's GPS.
 */
export function readPlace(lng, lat) {
  const a = num(lng, -180, 180);
  const b = num(lat, -85, 85);
  if (a === null || b === null) return null;
  return { lng: Number(a.toFixed(5)), lat: Number(b.toFixed(5)) };
}

/** Longitude east of 180 or west of -180, as a map that wraps gives it. */
export const wrapLng = (lng) => ((((lng + 180) % 360) + 360) % 360) - 180;

/** The "More markers" box: one `longitude,latitude` a line, at most `room`. */
export function readMarkers(text, room = MAX_MARKERS) {
  const markers = [];
  let skipped = 0;
  for (const line of String(text ?? "").split("\n")) {
    if (!line.trim()) continue;
    const [a, b, ...rest] = line.split(",");
    const lng = num(a, -180, 180);
    const lat = num(b, -85, 85);
    if (rest.length || lng === null || lat === null || markers.length >= room)
      skipped++;
    else markers.push(`${lng},${lat}`);
  }
  return { markers, skipped };
}

const centre = (v) => {
  const { lng, lat } = v.place ?? START;
  return `${lng},${lat}`;
};
const allMarkers = (v) => [
  ...(v.place && v.marker ? [`${v.place.lng},${v.place.lat}`] : []),
  ...v.markers,
];

/** The query of the embed address, commas and bars left readable. */
export function embedQuery(v) {
  const q = new URLSearchParams();
  q.set("style", v.style);
  q.set("center", centre(v));
  if (v.zoom !== null) q.set("zoom", String(v.zoom));
  const markers = allMarkers(v);
  if (markers.length) q.set("markers", markers.join("|"));
  if (!v.controls) q.set("controls", "0");
  if (v.label) q.set("label", v.label);
  return plain(q);
}

export function iframeSnippet(v, site) {
  const src = esc(`${site}/embed/?${embedQuery(v)}`);
  return `<iframe\n  src="${src}"\n  width="100%" height="${v.height}"\n  loading="lazy"\n  title="${esc(v.label || "Map")}"></iframe>`;
}

export function scriptSnippet(v, scriptUrl, integrity) {
  const attrs = [`style-name="${v.style}"`, `center="${centre(v)}"`];
  if (v.zoom !== null) attrs.push(`zoom="${v.zoom}"`);
  const markers = allMarkers(v);
  if (markers.length) attrs.push(`markers="${markers.join("|")}"`);
  if (!v.controls) attrs.push(`controls="0"`);
  if (v.label) attrs.push(`label="${esc(v.label)}"`);
  attrs.push(`height="${v.height}"`);
  const sri = integrity
    ? ` integrity="${integrity}" crossorigin="anonymous"`
    : "";
  return `<script type="module" src="${scriptUrl}"${sri}></script>\n<nyuchi-map ${attrs.join(" ")}></nyuchi-map>`;
}
