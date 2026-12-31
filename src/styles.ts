import { layers, namedFlavor } from "@protomaps/basemaps";

/** Style names this service publishes, and the Protomaps flavor behind each. */
export const STYLES: Readonly<Record<string, string>> = {
  light: "light",
  dark: "dark",
  // The street map's roads and names over a satellite picture.
  satellite: "dark",
  // The light street map with the hills shaded.
  terrain: "light",
};

export const STYLE_NAMES = Object.keys(STYLES);

/**
 * The satellite archive covers every stored region to this zoom, and some
 * places deeper (docs/raster-sources.md). The style draws the picture of this
 * zoom, enlarged, under the detailed one, so no place turns blank.
 */
export const SATELLITE_EVERYWHERE_ZOOM = 10;

type Layer = ReturnType<typeof layers>[number];

const PICTURE = { type: "raster", source: "satellite" } as const;

/** Names in white with a dark edge, thin roads, and no fills over the picture. */
function overPicture(all: Layer[]): unknown[] {
  const lines = all
    .filter(
      (l) =>
        l.type === "line" &&
        !l.id.includes("casing") &&
        /^(roads_(minor|link|major|highway|bridges_|tunnels_)|boundaries)/.test(
          l.id,
        ),
    )
    .map((l) => ({
      ...l,
      paint: {
        ...l.paint,
        "line-color": l.id.startsWith("boundaries") ? "#ffffff" : "#ffe9b8",
        "line-opacity": l.id.startsWith("boundaries") ? 0.8 : 0.45,
      },
    }));
  const names = all
    .filter((l) => l.type === "symbol")
    .map((l) => ({
      ...l,
      paint: {
        ...l.paint,
        ...(l.id === "roads_oneway"
          ? {}
          : {
              "text-color": "#ffffff",
              "text-halo-color": "rgba(0, 0, 0, 0.75)",
              "text-halo-width": 1.4,
            }),
      },
    }));
  return [
    {
      id: "background",
      type: "background",
      paint: { "background-color": "#0b1a26" },
    },
    { id: "satellite_everywhere", ...PICTURE, source: "satellite_everywhere" },
    { id: "satellite", ...PICTURE },
    ...lines,
    ...names,
  ];
}

/** Hill shading above the land's colours and below water, roads and names. */
function withHills(all: Layer[]): unknown[] {
  const at = all.findIndex((l) => l.id === "water");
  return [
    ...all.slice(0, at),
    {
      id: "hills",
      type: "hillshade",
      source: "terrain",
      paint: {
        "hillshade-exaggeration": 0.45,
        "hillshade-shadow-color": "#5a5148",
        "hillshade-highlight-color": "#ffffff",
        "hillshade-accent-color": "#8a7f72",
      },
    },
    ...all.slice(at),
  ];
}

/**
 * Build a MapLibre style that references OUR tiles, glyphs and sprite only.
 *
 * The sources carry `url` and no credit: attribution reaches the map from each
 * TileJSON, so the credits (src/credits.ts) show exactly once.
 * No third-party host appears anywhere in the output.
 */
export function buildStyle(
  name: string,
  base: string,
  lang: string,
): Record<string, unknown> | null {
  const flavor = Object.hasOwn(STYLES, name) ? STYLES[name] : undefined;
  if (!flavor) return null;
  const all = layers("protomaps", namedFlavor(flavor), { lang });
  const picture = { type: "raster", tileSize: 256 };
  const more: Record<string, unknown> =
    name === "satellite"
      ? {
          satellite_everywhere: {
            ...picture,
            tiles: [`${base}/v1/sources/satellite/tiles/{z}/{x}/{y}.webp`],
            maxzoom: SATELLITE_EVERYWHERE_ZOOM,
          },
          satellite: {
            ...picture,
            url: `${base}/v1/sources/satellite/tiles.json`,
          },
        }
      : name === "terrain"
        ? {
            terrain: {
              type: "raster-dem",
              url: `${base}/v1/sources/terrain/tiles.json`,
              encoding: "terrarium",
              tileSize: 512,
            },
          }
        : {};
  return {
    version: 8,
    name: `Nyuchi basemap ${name}`,
    sources: {
      protomaps: { type: "vector", url: `${base}/v1/tiles.json` },
      ...more,
    },
    glyphs: `${base}/v1/fonts/{fontstack}/{range}.pbf`,
    sprite: `${base}/v1/sprites/${flavor}`,
    layers:
      name === "satellite"
        ? overPicture(all)
        : name === "terrain"
          ? withHills(all)
          : all,
  };
}
