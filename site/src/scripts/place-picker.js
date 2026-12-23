// The map on the Embed builder where somebody marks their place: tap it, drag
// the marker, or work it from the keyboard. It only reports where the place is;
// builder.js owns the form and the code.
//
// - Cooperative gestures: one finger scrolls the page and two move the map (Ctrl
//   and the wheel on a desktop), so the map never traps a phone. A tap, and a
//   drag that starts on the marker, still take one finger.
// - Keyboard: the arrow keys move the map and Enter marks its middle. The marker
//   takes focus too, and there the arrow keys move the marker (MapLibre's own).
import {
  GeolocateControl,
  Map as MapLibreMap,
  Marker,
  NavigationControl,
} from "maplibre-gl";
import { EXACT_ZOOM } from "./snippet.js";

/** Where the map opens, whatever the shape of the screen. */
const ZIMBABWE = [
  [25.2, -22.5],
  [33.1, -15.6],
];
/** The gold the embed page draws its markers in (embed.js). */
const MARKER_COLOUR = "#b8860b";
/** How long a tap waits to see whether it is the first half of a double tap. */
const DOUBLE_TAP_MS = 250;

const systemDark = window.matchMedia("(prefers-color-scheme: dark)");
const currentTheme = () =>
  document.documentElement.dataset.theme ??
  (systemDark.matches ? "dark" : "light");
const styleUrl = () => `/v1/styles/${currentTheme()}.json`;

/**
 * @param {HTMLElement} container
 * @param {{
 *   onPlace: (place: {lng: number, lat: number}, how: {exact: boolean, closer: boolean, done: boolean}) => void,
 *   onLocate: (found: boolean) => void,
 *   onFail: () => void,
 * }} on `exact`: the map was close enough for a tap to be on the spot. `closer`:
 *   it was not, and the map is moving in. `done`: false while the marker is
 *   still being dragged.
 */
export function createPicker(container, { onPlace, onLocate, onFail }) {
  const map = new MapLibreMap({
    container,
    style: styleUrl(),
    bounds: ZIMBABWE,
    fitBoundsOptions: { padding: 14 },
    maxPitch: 0,
    dragRotate: false,
    cooperativeGestures: true,
    attributionControl: { compact: true },
    locale: {
      "Map.Title": "Map for marking your place",
      "Marker.Title": "Your place. Use the arrow keys to move this marker.",
    },
  });
  map.touchZoomRotate.disableRotation();
  map.keyboard.disableRotation();

  // The credits start closed behind the (i), as on the Explorer.
  const closeCredits = () => {
    const credits = container.querySelector(".maplibregl-ctrl-attrib");
    credits?.removeAttribute("open");
    credits?.classList.remove("maplibregl-compact-show");
  };
  closeCredits();
  map.once("idle", closeCredits);

  map.addControl(new NavigationControl({ showCompass: false }), "top-right");
  // The browser asks first, and only when this is pressed. It moves the map and
  // no more: the position is not put in the form, the code or any address.
  const locate = new GeolocateControl({
    positionOptions: { enableHighAccuracy: true },
    fitBoundsOptions: { maxZoom: 17 },
    showAccuracyCircle: false,
  });
  map.addControl(locate, "top-right");
  locate.on("geolocate", () => onLocate(true));
  locate.on("error", () => onLocate(false));

  let loaded = false;
  map.on("load", () => (loaded = true));
  map.on("error", (event) => {
    // A missing tile is normal at the edges; a map that never drew is not.
    if (!loaded) onFail();
    else console.warn("map:", event?.error?.message ?? event?.error);
  });
  window.addEventListener("themechange", () => map.setStyle(styleUrl()));

  let marker = null;
  const report = (done, closer = false) =>
    onPlace(marker.getLngLat(), {
      exact: map.getZoom() >= EXACT_ZOOM,
      closer,
      done,
    });

  function show(place) {
    if (!place) {
      marker?.remove();
      marker = null;
    } else if (marker) {
      marker.setLngLat(place);
    } else {
      marker = new Marker({ color: MARKER_COLOUR, draggable: true })
        .setLngLat(place)
        .addTo(map);
      marker.on("drag", () => report(false));
      marker.on("dragend", () => report(true));
    }
  }

  /** Mark a point. From far out, also come closer so the next tap can be exact. */
  function mark(point) {
    show(point);
    const zoom = map.getZoom();
    const closer = zoom < EXACT_ZOOM;
    report(true, closer);
    if (closer)
      map.easeTo({ center: point, zoom: Math.min(zoom + 3, EXACT_ZOOM + 1) });
  }

  // A single tap marks; a double tap zooms in, as on any map, and marks nothing.
  let waiting = 0;
  const cancel = () => {
    clearTimeout(waiting);
    waiting = 0;
  };
  map.on("zoomstart", cancel);
  map.on("click", (event) => {
    // A tap on the marker says it is right: keep it where it is.
    if (marker?.getElement().contains(event.originalEvent.target))
      return report(true);
    if (waiting) return cancel();
    waiting = setTimeout(() => {
      waiting = 0;
      mark(event.lngLat);
    }, DOUBLE_TAP_MS);
  });

  const markMiddle = () => mark(map.getCenter());
  map.getCanvas().addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    markMiddle();
  });

  return {
    show,
    markMiddle,
    goTo: (place, zoom) =>
      map.jumpTo({ center: place, zoom: Math.max(zoom, 0) }),
    getZoom: () => map.getZoom(),
  };
}
