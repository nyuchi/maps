/**
 * The ONE place attribution strings live.
 *
 * The TileJSON (`/v1/tiles.json`) is the only thing that carries them to a
 * map: the styles reference the tiles by `url` and add no attribution of
 * their own, so MapLibre shows each credit exactly once. Never write a
 * credit string anywhere else; add it here and `test/credits.test.ts`
 * checks it appears once.
 */

export interface Credit {
  /** Stable id, unique in the list. */
  readonly id: string;
  /** The text shown to people, unique in the list. */
  readonly text: string;
  /** Where the credit links to. */
  readonly url: string;
  /** Shown only for the sources that name it (src/sources.ts), not by default. */
  readonly bySource?: boolean;
}

export const CREDITS: readonly Credit[] = [
  {
    id: "nyuchi-maps",
    text: "Nyuchi Maps",
    url: "https://maps.nyuchi.com",
  },
  {
    // Required by the ODbL for anything derived from OpenStreetMap.
    id: "osm",
    text: "© OpenStreetMap contributors",
    url: "https://www.openstreetmap.org/copyright",
  },
  {
    // Required by CC BY 4.0 (the ESA WorldCover Sentinel-2 yearly picture), in
    // the publisher's own words.
    id: "worldcover",
    text: "ESA WorldCover project 2021 / Contains modified Copernicus Sentinel data (2021) processed by ESA WorldCover consortium",
    url: "https://esa-worldcover.org",
    bySource: true,
  },
  {
    // Article 6(b) of the Copernicus DEM licence: this wording is set.
    id: "copernicus-dem",
    text: "Produced using Copernicus WorldDEM-30 © DLR e.V. 2010-2014 and © Airbus Defence and Space GmbH 2014-2018 provided under COPERNICUS by the European Union and ESA; all rights reserved",
    url: "https://registry.opendata.aws/copernicus-dem/",
    bySource: true,
  },
  // TODO(protomaps): add a Protomaps credit here ONLY if its terms ask for
  // one. As recorded when this was written, the Protomaps basemap downloads
  // name only OpenStreetMap attribution (the tiles are an ODbL Produced
  // Work), so no Protomaps credit is listed. Re-check
  // https://docs.protomaps.com/basemaps/downloads before the first public
  // release and whenever the build source changes.
];

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function select(ids?: readonly string[]): readonly Credit[] {
  return CREDITS.filter((c) => (ids ? ids.includes(c.id) : !c.bySource));
}

/** HTML for TileJSON / MapLibre attribution controls (all credits by default). */
export function attributionHtml(ids?: readonly string[]): string {
  return select(ids)
    .map((c) => `<a href="${escapeHtml(c.url)}">${escapeHtml(c.text)}</a>`)
    .join(" | ");
}

/** Plain text, for logs and non-HTML consumers. */
export function attributionText(ids?: readonly string[]): string {
  return select(ids)
    .map((c) => c.text)
    .join(" | ");
}
