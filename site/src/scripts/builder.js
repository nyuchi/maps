// Embed builder: somebody marks their place on the map (place-picker.js) or types
// it, and this turns the form into an embed URL, previews it in an iframe on THIS
// origin, and writes the iframe and script snippets (snippet.js). There is no key
// handling: keys arrive with the Maps API. Who may frame the embed page is the
// frame-ancestors policy the service itself sends (today: any website), which
// this page reads and shows.
import { createPicker } from "./place-picker.js";
import {
  MAX_MARKERS,
  PLACE_ZOOM,
  START,
  embedQuery,
  iframeSnippet,
  num,
  readMarkers,
  readPlace,
  scriptSnippet,
  wrapLng,
} from "./snippet.js";

const form = document.getElementById("embed-form");
const preview = document.getElementById("preview");
const iframeOut = document.getElementById("iframe-code");
const scriptOut = document.getElementById("script-code");
const placeNote = document.getElementById("place-note");
const toCode = document.getElementById("to-code");
const markersNote = document.getElementById("markers-note");
const ancestors = document.getElementById("ancestors");
const { lat, lng, zoom, near } = form.elements;
const SITE = form.dataset.site;
const ELEMENT = form.dataset.element;

let integrity = null;
let picker = null;
// The zoom box follows the place until somebody sets it themselves.
let zoomChosen = false;

function values() {
  const data = new FormData(form);
  const place = readPlace(data.get("lng"), data.get("lat"));
  const marker = data.get("marker") === "on";
  const room = MAX_MARKERS - (place && marker ? 1 : 0);
  return {
    style: data.get("style") === "dark" ? "dark" : "light",
    place,
    marker,
    zoom: num(data.get("zoom"), 0, 22),
    height: num(data.get("height"), 120, 2000) ?? 400,
    controls: data.get("controls") === "on",
    label: String(data.get("label") ?? "")
      .trim()
      .slice(0, 100),
    ...readMarkers(data.get("markers"), room),
  };
}

function render({ withPreview = true } = {}) {
  const v = values();
  iframeOut.textContent = iframeSnippet(v, SITE);
  scriptOut.textContent = scriptSnippet(v, `${SITE}${ELEMENT}`, integrity);
  toCode.hidden = !v.place;
  markersNote.textContent = v.skipped
    ? `${v.skipped} marker line${v.skipped === 1 ? " was" : "s were"} ignored: write longitude,latitude, at most ${MAX_MARKERS} markers in all.`
    : "";
  if (!withPreview) return;
  // The preview uses this page's own origin, so it works wherever the page is.
  const src = `/embed/?${embedQuery(v)}`;
  if (preview.getAttribute("src") !== src) preview.setAttribute("src", src);
  preview.style.height = `${v.height}px`;
  preview.title = v.label || "Preview of the embedded map";
}

function fitZoom(place) {
  if (!zoomChosen) zoom.value = String(place ? PLACE_ZOOM : START.zoom);
}

function onPlace(point, { exact, closer, done }) {
  const place = readPlace(wrapLng(point.lng), point.lat);
  if (!place) return;
  lng.value = String(place.lng);
  lat.value = String(place.lat);
  fitZoom(place);
  // While the marker is dragged the code follows it; the preview, which is a
  // whole page, loads once it is dropped.
  render({ withPreview: done });
  if (!done) return;
  placeNote.textContent = exact
    ? `Your place is marked at latitude ${place.lat}, longitude ${place.lng}. The code is ready to copy.`
    : closer
      ? "Marked, but from far out. The map has moved closer: now tap the exact spot."
      : "Marked, but from far out. Zoom in, then tap the exact spot.";
}

/** Somebody typed in the latitude or longitude box. */
function onTyped() {
  const { place } = values();
  picker?.show(place);
  fitZoom(place);
  if (place) {
    placeNote.textContent = `Your place is marked at latitude ${place.lat}, longitude ${place.lng}. The code is ready to copy.`;
  } else {
    placeNote.textContent =
      lat.value || lng.value
        ? "Type both numbers: latitude from -85 to 85, longitude from -180 to 180."
        : "No place is marked yet, so the code shows all of Zimbabwe.";
  }
}

let timer = 0;
form.addEventListener("input", (event) => {
  if (event.target === zoom) zoomChosen = true;
  clearTimeout(timer);
  timer = setTimeout(() => {
    if (event.target === lat || event.target === lng) onTyped();
    render();
  }, 200);
});
form.addEventListener("change", (event) => {
  if (event.target === near) {
    const [x, y] = near.value.split(",").map(Number);
    if (near.value) picker?.goTo({ lng: x, lat: y }, 13);
    return;
  }
  if (event.target === lat || event.target === lng) {
    onTyped();
    const { place } = values();
    if (place) picker?.goTo(place, Math.max(picker.getZoom(), PLACE_ZOOM));
  }
  render();
});
form.addEventListener("submit", (event) => event.preventDefault());

// The subresource-integrity hash of the exact script file the snippet names.
async function computeIntegrity() {
  try {
    const res = await fetch(ELEMENT);
    if (!res.ok) return;
    const digest = await crypto.subtle.digest(
      "SHA-384",
      await res.arrayBuffer(),
    );
    integrity = `sha384-${btoa(String.fromCharCode(...new Uint8Array(digest)))}`;
    render();
  } catch {
    // Without the hash the snippet is still correct, just not pinned.
  }
}

// Who may put the embed page in a frame today: what the service says.
async function readAncestors() {
  try {
    const res = await fetch("/embed/");
    const csp = res.headers.get("content-security-policy") ?? "";
    const list =
      /(?:^|;)\s*frame-ancestors\s+([^;]*)/
        .exec(csp)?.[1]
        .trim()
        .split(/\s+/) ?? [];
    ancestors.replaceChildren(
      ...list.map((entry) => {
        const li = document.createElement("li");
        li.dataset.slot = "badge";
        li.className =
          "inline-flex items-center rounded-sm bg-muted px-3.5 py-px text-body-sm font-mono";
        li.textContent =
          entry === "'self'"
            ? "this site (the preview)"
            : entry === "*"
              ? "any website"
              : entry;
        return li;
      }),
    );
  } catch {
    ancestors.textContent = "Not available: the embed page did not answer.";
  }
}

function onFail() {
  placeNote.textContent =
    "The map could not load here. You can still type the latitude and longitude of your place below.";
}

try {
  picker = createPicker(document.getElementById("picker"), {
    onPlace,
    onFail,
    onLocate(found) {
      placeNote.textContent = found
        ? "The blue dot is about where you are. Tap the exact spot of your place."
        : "Your browser did not share where you are. Choose a town, or move the map to your place.";
    },
  });
  form
    .querySelector('[name="mark-middle"]')
    .addEventListener("click", picker.markMiddle);
} catch {
  // No WebGL: the boxes and the snippets work without the map.
  onFail();
}

render();
computeIntegrity();
readAncestors();
