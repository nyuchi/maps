import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import builderJs from "../site/src/scripts/builder.js?raw";
import embedJs from "../site/src/scripts/embed.js?raw";
import explorerJs from "../site/src/scripts/explorer.js?raw";
import buttonsJs from "../site/src/scripts/map-buttons.js?raw";
import pickerJs from "../site/src/scripts/place-picker.js?raw";
// @ts-expect-error plain JavaScript, the page's own module: no types.
import * as snippet from "../site/src/scripts/snippet.js";
// @ts-expect-error plain JavaScript, the page's own module: no types.
import { placeInWords } from "../site/src/scripts/can-draw.js";

// The Embed builder: the code it writes, and the promises its page makes.

const SITE = "https://maps.nyuchi.com";
const base = {
  style: "light",
  place: { lng: 31.0522, lat: -17.8292 },
  marker: true,
  zoom: 15,
  height: 400,
  controls: true,
  label: "Map showing where to find us",
  markers: [] as string[],
};

/** The iframe's address, read back as a browser would. */
function address(html: string): URL {
  const src = html.match(/\ssrc="([^"]+)"/)![1]!.replaceAll("&amp;", "&");
  return new URL(src);
}

describe("a marked place", () => {
  it("is the middle of the map and its first marker, longitude first", () => {
    const url = address(snippet.iframeSnippet(base, SITE));
    expect(url.origin + url.pathname).toBe(`${SITE}/embed/`);
    expect(url.searchParams.get("center")).toBe("31.0522,-17.8292");
    expect(url.searchParams.get("markers")).toBe("31.0522,-17.8292");
    expect(url.searchParams.get("zoom")).toBe("15");
  });

  it("keeps the address format sites already use", () => {
    // Written by the builder before places could be tapped. Only these names.
    const v = {
      ...base,
      style: "dark",
      place: { lng: 31.05, lat: -17.83 },
      zoom: 11,
      controls: false,
      label: "Map of Harare",
      marker: false,
      markers: ["31.05,-17.83", "31.1,-17.8"],
    };
    expect(snippet.embedQuery(v)).toBe(
      "style=dark&center=31.05,-17.83&zoom=11&markers=31.05,-17.83|31.1,-17.8&controls=0&label=Map+of+Harare",
    );
    for (const name of new URLSearchParams(snippet.embedQuery(v)).keys())
      expect(embedJs, name).toMatch(
        new RegExp(`params\\.(?:get|has)\\("${name}"\\)`),
      );
  });

  it("can go without its marker, and comes before any others", () => {
    const more = { ...base, markers: ["28.58,-20.15"] };
    const markers = (v: typeof base) =>
      address(snippet.iframeSnippet(v, SITE)).searchParams.get("markers");
    expect(markers(more)).toBe("31.0522,-17.8292|28.58,-20.15");
    expect(markers({ ...more, marker: false })).toBe("28.58,-20.15");
    expect(markers({ ...base, marker: false })).toBeNull();
  });

  it("is the same in the script snippet", () => {
    const code = snippet.scriptSnippet(base, `${SITE}/m.js`, "sha384-x");
    expect(code).toContain('center="31.0522,-17.8292"');
    expect(code).toContain('markers="31.0522,-17.8292"');
    expect(code).toContain('integrity="sha384-x"');
  });

  it("shows all of Zimbabwe, and no marker, until there is one", () => {
    const q = address(
      snippet.iframeSnippet(
        { ...base, place: null, zoom: snippet.START.zoom },
        SITE,
      ),
    ).searchParams;
    expect(q.get("center")).toBe("29.2,-19");
    expect(q.get("markers")).toBeNull();
  });

  it("cannot break out of the snippet with its description", () => {
    const label = `"><script>alert(1)</script>`;
    const html: string = snippet.iframeSnippet({ ...base, label }, SITE);
    expect(html).not.toContain("<script");
    expect(html.match(/<iframe/g)).toHaveLength(1);
    expect(address(html).searchParams.get("label")).toBe(label);
  });
});

describe("reading what somebody typed or tapped", () => {
  it("takes a pair of numbers on the map, to about a metre", () => {
    expect(snippet.readPlace("31.0522199", " -17.8292 ")).toEqual({
      lng: 31.05222,
      lat: -17.8292,
    });
    expect(snippet.readPlace(0, 0)).toEqual({ lng: 0, lat: 0 });
  });

  it.each([
    ["", ""],
    ["31.05", ""],
    ["", "-17.83"],
    ["abc", "-17.83"],
    ["181", "-17.83"],
    ["31.05", "-86"],
    [null, null],
  ])("has no place for %j, %j", (lng, lat) => {
    expect(snippet.readPlace(lng, lat)).toBeNull();
  });

  it("brings a tap on a map that wrapped round back to the real longitude", () => {
    expect(snippet.wrapLng(391)).toBeCloseTo(31);
    expect(snippet.wrapLng(-329)).toBeCloseTo(31);
    expect(snippet.wrapLng(31)).toBeCloseTo(31);
  });

  it("counts the marker lines it leaves out, and holds the limit", () => {
    expect(
      snippet.readMarkers("31,-18\n\n -18 \n1,2,3\n200,0\n28.5,-20"),
    ).toEqual({ markers: ["31,-18", "28.5,-20"], skipped: 3 });
    const many = Array(60).fill("31,-18").join("\n");
    expect(snippet.readMarkers(many).markers).toHaveLength(50);
    expect(snippet.readMarkers(many, 49)).toMatchObject({ skipped: 11 });
  });
});

describe("the map for marking a place", () => {
  it("does not trap a phone's scroll, and takes a tap, a drag and a key", () => {
    expect(pickerJs).toMatch(/cooperativeGestures:\s*true/);
    expect(pickerJs).toMatch(/draggable:\s*true/);
    expect(pickerJs).toMatch(/map\.on\("click"/);
    expect(pickerJs).toContain('event.key !== "Enter"');
  });

  it("never puts the visitor's own position in the form or an address", () => {
    // The preview's address goes to the service, so "Find my location" may only
    // move the map. Its handler is told that it worked, not where.
    expect(pickerJs).toContain('locate.on("geolocate", () => onLocate(true))');
    for (const source of [pickerJs, builderJs, buttonsJs])
      expect(source).not.toMatch(/navigator\.geolocation|coords/);
  });

  it("groups the location button and the compass, as on the Explorer", () => {
    for (const source of [pickerJs, explorerJs]) {
      expect(source).toContain("import { FIND_LOCALE, findButtons }");
      expect(source).toMatch(/findButtons\(\d+\)/);
      // A compass says nothing on a map that cannot be turned.
      expect(source).not.toMatch(/disableRotation|dragRotate:\s*false/);
    }
    expect(buttonsJs).toMatch(/pill\.append\(locate\.onAdd\(map\), compass/);
  });

  it("keeps the boxes, a button and instructions for people who do not tap", async () => {
    const res = await SELF.fetch("https://maps.test/embed-builder/");
    const html = await res.text();
    expect(html).toMatch(/<label[^>]*for="field-lat"/);
    expect(html).toMatch(/<label[^>]*for="field-lng"/);
    expect(html).toMatch(/<button[^>]*name="mark-middle"/);
    expect(html).toMatch(/id="place-note"[^>]*role="status"/);
    expect(html).toContain('aria-describedby="picker-keys"');
    expect(html).toContain("press Enter to mark the middle of the map");
    expect(html).toContain("/assets/vendor/maplibre-gl/");
    expect(res.headers.get("Permissions-Policy")).toContain(
      "geolocation=(self)",
    );
  });
});

describe("a map that cannot start", () => {
  const harare = { lng: 31.0522, lat: -17.8292 };

  it("says the place in words: pins first, else the centre, latitude first", () => {
    expect(
      placeInWords({ label: "Our shop", centre: harare, markers: [harare] }),
    ).toBe("Our shop. Marked at -17.8292, 31.0522 (latitude, longitude).");
    expect(placeInWords({ centre: harare })).toBe(
      "Centred on -17.8292, 31.0522 (latitude, longitude).",
    );
    expect(placeInWords({})).toBe("");
  });

  it("names five pins at most and counts the rest", () => {
    const words = placeInWords({ markers: Array(7).fill(harare) });
    expect(words.match(/-17\.8292/g)).toHaveLength(5);
    expect(words).toContain("and 2 more");
  });
});
