import type { NavItem } from "@bundu/ui/app/nav";
import { CONSOLE_KEYS_URL } from "../config";

/** The sidebar, the drawer and the search palette. */
export const NAV = [
  {
    href: "/",
    label: "Overview",
    icon: "home",
    group: "Maps",
    description: "Service health, tile facts and coverage",
  },
  {
    href: "/explorer/",
    label: "Explorer",
    icon: "map-pin",
    group: "Build",
    description: "The live map, light and dark",
  },
  {
    href: "/embed-builder/",
    label: "Embed builder",
    icon: "code",
    group: "Build",
    description: "Iframe and script snippets with a live preview",
  },
  {
    href: "/endpoints/",
    label: "Endpoints",
    icon: "terminal",
    group: "Build",
    description: "TileJSON, tiles, styles, glyphs and sprites, with snippets",
  },
  {
    href: CONSOLE_KEYS_URL,
    label: "Keys",
    icon: "key",
    group: "Manage",
    badge: "Console",
    description: "Keys and usage, in the Nyuchi Console",
  },
  {
    href: "/docs/",
    label: "Docs",
    icon: "book",
    group: "Learn",
    description: "The contract, the tile format and the credit rule",
  },
  {
    href: "/status/",
    label: "Status",
    icon: "activity",
    group: "Learn",
    description: "Live checks of this service, measured from your browser",
  },
] as const;

export const GROUP_ORDER = ["Maps", "Build", "Manage", "Learn"];

/** The header's sections, from 48rem. */
export const SECTIONS = [
  { href: "/explorer/", label: "Explorer" },
  { href: "/endpoints/", label: "Endpoints" },
  { href: "/docs/", label: "Docs" },
];

/** The phone menu: four places in the pill, and the map as the round button beside it. */
export const PHONE_NAV: NavItem[] = [
  { href: "/", label: "Overview", icon: "home" },
  { href: "/endpoints/", label: "Endpoints", icon: "terminal" },
  { href: "/embed-builder/", label: "Embed", icon: "code" },
  { href: "/docs/", label: "Docs", icon: "book" },
  { href: "/explorer/", label: "Explorer", icon: "map-pin" },
];
