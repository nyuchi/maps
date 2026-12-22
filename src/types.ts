import type { DemandLedger } from "./regions/ledger";
import type { Params as TilesParams } from "./refresh/workflow";

export interface Env {
  /** Static assets binding: the map page and its files (public/). */
  ASSETS: Fetcher;
  /** R2 bucket holding the PMTiles archive, glyphs and sprites. */
  MAPS_BUCKET: R2Bucket;
  /** The storage Worker, beside the bucket (src/storage/). Optional: without it R2 is read directly. */
  STORAGE?: Fetcher;
  /** Milliseconds to wait for the storage Worker before reading R2. Default 2500. */
  STORAGE_TIMEOUT_MS?: string;
  /** Workers rate limiting binding, keyed by client IP. */
  RATE_LIMITER?: RateLimit;
  /** Public origin for URLs in TileJSON and styles (no trailing slash). */
  PUBLIC_BASE_URL?: string;
  /** Comma-separated origins that may record region demand: the fallback for ALLOWLIST. */
  ALLOWED_ORIGINS?: string;
  /** KV namespace nyuchi-maps-allowlist: key "origins" holds the allow-list (src/allowlist.ts). */
  ALLOWLIST?: KVNamespace;
  /** Origin auth mode: "off" (default), "log" or "enforce". */
  ORIGIN_AUTH?: string;
  /** Secret: verification keys as "kid:secret,kid:secret" (see originauth). */
  ORIGIN_AUTH_KEYS?: string;
  /** Allowed clock skew and credential lifetime in seconds (5 to 300, 60). */
  ORIGIN_AUTH_WINDOW_SECONDS?: string;
  /** Object key of the PMTiles archive; the fallback when there is no pointer. */
  TILES_KEY?: string;
  /** Edge cache key segment when there is no pointer; bump when the archive is replaced. */
  TILES_VERSION?: string;
  /** Object key of the live-archive pointer (src/current.ts), written by the tiles Workflow. Default tiles/current.json. */
  TILES_POINTER_KEY?: string;
  /** On-demand regions: "on" enables them; anything else leaves the Worker as it was. */
  ONDEMAND_REGIONS?: string;
  /** Demand ledger Durable Object (SQLite). */
  DEMAND?: DurableObjectNamespace<DemandLedger>;
  /** Secret: bearer token for /internal/v1/regions (the builder's). */
  BUILDER_TOKEN?: string;
  /** Object key of the regions manifest. Default tiles/regions.json. */
  MANIFEST_KEY?: string;
  /** Seconds the manifest is held in memory. Default 60. */
  MANIFEST_TTL_SECONDS?: string;
  /** Name of the one ledger instance. Default "ledger". */
  LEDGER_NAME?: string;
  /** "upstream" reads a single tile from the planet build; default is a 204. */
  FALLBACK_MODE?: string;
  /** The only host the upstream planet build may be read from. */
  UPSTREAM_ALLOWED_HOST?: string;
  FALLBACK_TIMEOUT_MS?: string;
  /** "0" lets a request without an allowed Origin record demand. */
  DEMAND_REQUIRE_ORIGIN?: string;
  DEMAND_MIN_TILES?: string;
  DEMAND_IP_CELLS_PER_DAY?: string;
  DEMAND_IP_HITS_PER_DAY?: string;
  DEMAND_NEW_CELLS_PER_DAY?: string;
  DEMAND_MAX_PENDING?: string;
  UPSTREAM_TILES_PER_DAY?: string;
  /** Analytics Engine dataset for per-app usage counts (src/usage.ts). */
  USAGE?: AnalyticsEngineDataset;
  /** Milliseconds one R2 call may take before it counts as failed. Default 5000. */
  R2_TIMEOUT_MS?: string;
  /** Failures inside the window that open a circuit breaker. Default 5. */
  BREAKER_FAILURES?: string;
  /** Window for counting breaker failures, in seconds. Default 30. */
  BREAKER_WINDOW_SECONDS?: string;
  /** Seconds an open breaker fails calls at once before a trial. Default 15. */
  BREAKER_OPEN_SECONDS?: string;
  /**
   * "off" stops a newly queued cell from starting the tiles Workflow at once
   * (its 30-minute schedule still builds it). The parity run sets it so a
   * local Workflow does not race the replayed builder for the same cell.
   */
  REGION_BUILD_ON_DEMAND?: string;
  /** The tiles Workflow (src/refresh): weekly refresh and region builds. */
  TILES_WORKFLOW?: Workflow<TilesParams>;
  /** Set to "off" to skip the Cache API (tests). */
  EDGE_CACHE?: string;
}

/** Per-request values set by middleware. */
export interface AppVariables {
  /** True once originauth has verified a signed X-Nyuchi-Origin credential (log or enforce mode). */
  originVerified?: boolean;
}

export type AppEnv = { Bindings: Env; Variables: AppVariables };
