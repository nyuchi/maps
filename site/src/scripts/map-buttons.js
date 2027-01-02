// The two buttons that help somebody find themselves on a map, in one pill:
// "show where I am" and the compass. The Embed builder and the Explorer share
// them. They are MapLibre's own controls, so the behaviour is MapLibre's; the
// pill and the icons are in maps.css (.maps-find).
import { GeolocateControl, NavigationControl } from "maplibre-gl";

/** What the two buttons are called, for the map's `locale`. */
export const FIND_LOCALE = {
  "GeolocateControl.FindMyLocation": "Show where I am",
  "GeolocateControl.LocationNotAvailable":
    "Your location is off for this site in your browser",
  "NavigationControl.ResetBearing": "Compass: put north back at the top",
};

/**
 * @param {number} maxZoom how close the map comes when it finds somebody
 * @returns {{control: import("maplibre-gl").IControl, locate: GeolocateControl}}
 *   The browser asks for the position first, and only when the button is
 *   pressed. The button moves the map and does no more.
 */
export function findButtons(maxZoom) {
  const locate = new GeolocateControl({
    positionOptions: { enableHighAccuracy: true },
    fitBoundsOptions: { maxZoom },
    showAccuracyCircle: false,
  });
  const compass = new NavigationControl({
    showZoom: false,
    visualizePitch: false,
  });
  const pill = document.createElement("div");
  pill.className = "maplibregl-ctrl maps-find";
  return {
    locate,
    control: {
      onAdd(map) {
        pill.append(locate.onAdd(map), compass.onAdd(map));
        return pill;
      },
      onRemove() {
        locate.onRemove();
        compass.onRemove();
        pill.remove();
      },
    },
  };
}
