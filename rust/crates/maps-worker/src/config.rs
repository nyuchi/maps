//! Configuration from the Worker's environment, validated once per isolate.
//!
//! Required bindings are checked at startup: a Worker that cannot reach its
//! bucket or its assets answers every request `500 misconfigured` and logs the
//! names of what is missing, rather than failing later in a handler.

use std::cell::RefCell;

use maps_core::ledger::Caps;
use worker::Env;

/// The TypeScript `Env`, as read here.
#[derive(Debug, Clone, Default)]
pub struct Config {
    pub public_base_url: Option<String>,
    pub allowed_origins: Option<String>,
    pub origin_auth: Option<String>,
    pub origin_auth_keys: Option<String>,
    pub origin_auth_window_seconds: Option<String>,
    pub tiles_key: Option<String>,
    pub tiles_version: Option<String>,
    /// `TILES_POINTER_KEY`: the live-archive pointer (default `tiles/current.json`).
    pub tiles_pointer_key: Option<String>,
    pub ondemand_regions: Option<String>,
    pub builder_token: Option<String>,
    pub manifest_key: Option<String>,
    pub manifest_ttl_seconds: Option<String>,
    pub ledger_name: Option<String>,
    pub fallback_mode: Option<String>,
    pub upstream_allowed_host: Option<String>,
    pub fallback_timeout_ms: Option<String>,
    pub demand_require_origin: Option<String>,
    pub demand_min_tiles: Option<String>,
    pub demand_ip_cells_per_day: Option<String>,
    pub demand_ip_hits_per_day: Option<String>,
    pub demand_new_cells_per_day: Option<String>,
    pub demand_max_pending: Option<String>,
    pub upstream_tiles_per_day: Option<String>,
    pub edge_cache: Option<String>,
    /// `LEDGER_BACKEND`: "local" (default, this Worker's own Durable Object) or
    /// "legacy" (the TypeScript Worker's ledger, reached by RPC, and its builder
    /// routes by the `LEGACY` service binding). "legacy" is how the Rust Worker
    /// takes over the hostname without moving the ledger's state.
    pub ledger_backend: Option<String>,
    /// The `DEMAND` Durable Object binding is present.
    pub has_demand: bool,
}

/// The default archive key.
pub const DEFAULT_TILES_KEY: &str = "tiles/nyuchi-maps.pmtiles";

fn var(env: &Env, name: &str) -> Option<String> {
    env.var(name)
        .ok()
        .map(|v| v.to_string())
        .or_else(|| env.secret(name).ok().map(|s| s.to_string()))
}

fn cfg_backend(v: &Option<String>) -> Option<String> {
    v.clone().filter(|s| !s.is_empty())
}

fn num(value: Option<&String>, fallback: f64) -> f64 {
    match value {
        Some(v) if !v.trim().is_empty() => v
            .trim()
            .parse::<f64>()
            .ok()
            .filter(|n| n.is_finite() && *n >= 0.0)
            .unwrap_or(fallback),
        _ => fallback,
    }
}

impl Config {
    /// Read every setting. Returns the names of missing required bindings as
    /// the error.
    ///
    /// # Errors
    /// The list of problems, for the log.
    pub fn load(env: &Env) -> Result<Self, Vec<String>> {
        let mut problems = Vec::new();
        if env.bucket("MAPS_BUCKET").is_err() {
            problems.push("binding MAPS_BUCKET (R2) is missing".to_string());
        }
        if env.assets("ASSETS").is_err() {
            problems.push("binding ASSETS is missing".to_string());
        }
        let v = |n: &str| var(env, n);
        let cfg = Self {
            public_base_url: v("PUBLIC_BASE_URL"),
            allowed_origins: v("ALLOWED_ORIGINS"),
            origin_auth: v("ORIGIN_AUTH"),
            origin_auth_keys: v("ORIGIN_AUTH_KEYS"),
            origin_auth_window_seconds: v("ORIGIN_AUTH_WINDOW_SECONDS"),
            tiles_key: v("TILES_KEY"),
            tiles_version: v("TILES_VERSION"),
            tiles_pointer_key: v("TILES_POINTER_KEY"),
            ondemand_regions: v("ONDEMAND_REGIONS"),
            builder_token: v("BUILDER_TOKEN"),
            manifest_key: v("MANIFEST_KEY"),
            manifest_ttl_seconds: v("MANIFEST_TTL_SECONDS"),
            ledger_name: v("LEDGER_NAME"),
            fallback_mode: v("FALLBACK_MODE"),
            upstream_allowed_host: v("UPSTREAM_ALLOWED_HOST"),
            fallback_timeout_ms: v("FALLBACK_TIMEOUT_MS"),
            demand_require_origin: v("DEMAND_REQUIRE_ORIGIN"),
            demand_min_tiles: v("DEMAND_MIN_TILES"),
            demand_ip_cells_per_day: v("DEMAND_IP_CELLS_PER_DAY"),
            demand_ip_hits_per_day: v("DEMAND_IP_HITS_PER_DAY"),
            demand_new_cells_per_day: v("DEMAND_NEW_CELLS_PER_DAY"),
            demand_max_pending: v("DEMAND_MAX_PENDING"),
            upstream_tiles_per_day: v("UPSTREAM_TILES_PER_DAY"),
            edge_cache: v("EDGE_CACHE"),
            ledger_backend: v("LEDGER_BACKEND"),
            has_demand: env.durable_object("DEMAND").is_ok(),
        };
        if let Some(b) = &cfg_backend(&var(env, "LEDGER_BACKEND")) {
            if b != "legacy" && b != "local" {
                problems.push("LEDGER_BACKEND must be local or legacy".to_string());
            }
            if b == "legacy" && env.service("LEGACY").is_err() {
                problems.push("LEDGER_BACKEND=legacy needs the LEGACY service binding".to_string());
            }
        }
        // A key that is set must be usable: fail fast on an unusable archive key.
        if let Some(k) = &cfg.tiles_key
            && (k.is_empty() || k.starts_with('/') || k.contains(".."))
        {
            problems.push("TILES_KEY must be a relative object key".to_string());
        }
        if problems.is_empty() {
            Ok(cfg)
        } else {
            Err(problems)
        }
    }

    /// The archive key.
    #[must_use]
    pub fn tiles_key(&self) -> &str {
        self.tiles_key
            .as_deref()
            .filter(|k| !k.is_empty())
            .unwrap_or(DEFAULT_TILES_KEY)
    }

    /// The live-archive pointer's object key.
    #[must_use]
    pub fn tiles_pointer_key(&self) -> &str {
        self.tiles_pointer_key
            .as_deref()
            .filter(|k| !k.is_empty())
            .unwrap_or(maps_core::current::DEFAULT_POINTER_KEY)
    }

    /// The archive named by the vars (the pre-pointer behaviour).
    #[must_use]
    pub fn archive_from_vars(&self) -> maps_core::current::CurrentArchive {
        maps_core::current::CurrentArchive {
            key: self.tiles_key().to_string(),
            version: self.tiles_version.clone().unwrap_or_default(),
        }
    }

    /// The ledger is the TypeScript Worker's (see `ledger_backend`).
    #[must_use]
    pub fn ledger_is_legacy(&self) -> bool {
        self.ledger_backend.as_deref() == Some("legacy")
    }

    /// On-demand regions are on (`ONDEMAND_REGIONS=on` and the ledger bound).
    #[must_use]
    pub fn regions_on(&self) -> bool {
        self.ondemand_regions.as_deref() == Some("on") && self.has_demand
    }

    /// The manifest object key.
    #[must_use]
    pub fn manifest_key(&self) -> &str {
        self.manifest_key
            .as_deref()
            .filter(|k| !k.is_empty())
            .unwrap_or("tiles/regions.json")
    }

    /// Milliseconds the manifest is held in memory.
    #[must_use]
    pub fn manifest_ttl_ms(&self) -> f64 {
        num(self.manifest_ttl_seconds.as_ref(), 60.0) * 1000.0
    }

    /// The name of the one ledger instance.
    #[must_use]
    pub fn ledger_name(&self) -> &str {
        self.ledger_name
            .as_deref()
            .filter(|k| !k.is_empty())
            .unwrap_or("ledger")
    }

    /// Milliseconds an upstream read may take.
    #[must_use]
    pub fn fallback_timeout_ms(&self) -> f64 {
        num(self.fallback_timeout_ms.as_ref(), 1500.0)
    }

    /// The abuse caps as the ledger receives them.
    #[must_use]
    pub fn caps_json(&self) -> serde_json::Value {
        let c = self.caps();
        serde_json::json!({
            "min_tiles": c.min_tiles, "ip_cells_per_day": c.ip_cells_per_day, "ip_hits_per_day": c.ip_hits_per_day,
            "new_cells_per_day": c.new_cells_per_day, "max_pending": c.max_pending, "upstream_per_day": c.upstream_per_day
        })
    }

    /// The abuse caps.
    #[must_use]
    #[allow(clippy::cast_possible_truncation)]
    pub fn caps(&self) -> Caps {
        let n = |v: &Option<String>, d: f64| num(v.as_ref(), d) as i64;
        Caps {
            min_tiles: n(&self.demand_min_tiles, 3.0).max(1),
            ip_cells_per_day: n(&self.demand_ip_cells_per_day, 5.0),
            ip_hits_per_day: n(&self.demand_ip_hits_per_day, 300.0),
            new_cells_per_day: n(&self.demand_new_cells_per_day, 40.0),
            max_pending: n(&self.demand_max_pending, 100.0),
            upstream_per_day: n(&self.upstream_tiles_per_day, 2000.0),
        }
    }
}

thread_local! {
    static LOADED: RefCell<Option<Result<Config, Vec<String>>>> = const { RefCell::new(None) };
}

/// The validated configuration, read once per isolate. Secrets can change
/// between deploys only with a new isolate, so caching is safe.
///
/// # Errors
/// The startup problems (logged by the caller).
pub fn get(env: &Env) -> Result<Config, Vec<String>> {
    LOADED.with(|l| {
        let mut slot = l.borrow_mut();
        slot.get_or_insert_with(|| Config::load(env)).clone()
    })
}
