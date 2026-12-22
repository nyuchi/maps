import type { Env } from "./types";

/**
 * Circuit breakers for the two things the Worker waits on: R2 (the archive,
 * glyphs, sprites, the regions manifest) and the demand ledger Durable Object.
 *
 * One breaker per name per isolate. Closed, it lets every call through and
 * counts failures; BREAKER_FAILURES failures inside BREAKER_WINDOW_SECONDS
 * open it. Open, calls fail at once for BREAKER_OPEN_SECONDS, so a slow or
 * failing dependency is not hammered by every request (and every client
 * retry). Then one call is let through as a trial: success closes it, failure
 * opens it again. State is per isolate on purpose: no shared store to fail.
 *
 * Every state change is one structured log line (event "maps.breaker"), so an
 * alert can watch for "state":"open".
 */

export interface BreakerOptions {
  failures: number;
  windowMs: number;
  openMs: number;
}

type State = "closed" | "open" | "half-open";

export class CircuitBreaker {
  private failedAt: number[] = [];
  private openUntil = 0;
  /** When the current trial started, or 0 when none is running. */
  private trialAt = 0;

  constructor(
    readonly name: string,
    public options: BreakerOptions,
  ) {}

  state(now: number = Date.now()): State {
    if (this.openUntil === 0) return "closed";
    return now < this.openUntil ? "open" : "half-open";
  }

  /** May a call go through now? Half-open lets exactly one trial through. */
  allow(now: number = Date.now()): boolean {
    const state = this.state(now);
    if (state === "closed") return true;
    if (state === "open") return false;
    // A trial whose request was cancelled reports nothing. After as long as
    // the breaker stays open, another call may try instead.
    if (this.trialAt !== 0 && now - this.trialAt < this.options.openMs) {
      return false;
    }
    this.trialAt = now;
    return true;
  }

  success(): void {
    this.failedAt = [];
    if (this.openUntil !== 0) {
      this.openUntil = 0;
      this.trialAt = 0;
      logBreaker(this.name, "closed");
    }
  }

  failure(now: number = Date.now()): void {
    if (this.openUntil !== 0) {
      // A failed trial (or a late failure while open): open again.
      this.trip(now);
      return;
    }
    const since = now - this.options.windowMs;
    this.failedAt = this.failedAt.filter((t) => t > since);
    this.failedAt.push(now);
    if (this.failedAt.length >= this.options.failures) this.trip(now);
  }

  /** Seconds a client should wait before retrying (at least 1). */
  retryAfterSeconds(now: number = Date.now()): number {
    const left = this.openUntil - now;
    return left > 0 ? Math.ceil(left / 1000) : DEFAULT_RETRY_AFTER_SECONDS;
  }

  private trip(now: number): void {
    this.openUntil = now + this.options.openMs;
    this.trialAt = 0;
    this.failedAt = [];
    logBreaker(this.name, "open", { seconds: this.options.openMs / 1000 });
  }
}

/** Retry-After for a failure while the breaker is still closed. */
export const DEFAULT_RETRY_AFTER_SECONDS = 5;

function logBreaker(
  name: string,
  state: State,
  extra: Record<string, unknown> = {},
): void {
  console.log(
    JSON.stringify({ event: "maps.breaker", breaker: name, state, ...extra }),
  );
}

function num(value: string | undefined, fallback: number, min = 0): number {
  if (value === undefined || value.trim() === "") return fallback;
  const n = Number(value);
  return Number.isFinite(n) && n >= min ? n : fallback;
}

export function breakerOptions(env: Env): BreakerOptions {
  return {
    failures: Math.floor(num(env.BREAKER_FAILURES, 5, 1)),
    windowMs: num(env.BREAKER_WINDOW_SECONDS, 30, 1) * 1000,
    openMs: num(env.BREAKER_OPEN_SECONDS, 15, 1) * 1000,
  };
}

/** How long one R2 call may take before it counts as failed. */
export const r2TimeoutMs = (env: Env): number =>
  num(env.R2_TIMEOUT_MS, 5000, 100);

const breakers = new Map<string, CircuitBreaker>();

export function breaker(env: Env, name: string): CircuitBreaker {
  const options = breakerOptions(env);
  let b = breakers.get(name);
  if (!b) {
    b = new CircuitBreaker(name, options);
    breakers.set(name, b);
  } else {
    b.options = options;
  }
  return b;
}

/** Tests: start every breaker closed. */
export function resetBreakers(): void {
  breakers.clear();
}

/**
 * R2 did not answer in time, failed, or its breaker is open. The app answers
 * 503 archive_unavailable with Retry-After (src/index.ts, onError).
 */
export class StorageUnavailableError extends Error {
  constructor(
    readonly retryAfter: number,
    readonly reason: string,
  ) {
    super(`storage unavailable: ${reason}`);
  }
}

class TimeoutError extends Error {}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new TimeoutError(`timed out after ${ms} ms`)),
      ms,
    );
  });
  return Promise.race([work, timeout]).finally(() => {
    if (timer !== null) clearTimeout(timer);
  });
}

/**
 * One R2 call through the "r2" breaker, with R2_TIMEOUT_MS. A null result
 * (object absent) is an answer, not a failure: only a thrown error or a
 * timeout counts.
 */
export async function guardedR2<T>(env: Env, op: () => Promise<T>): Promise<T> {
  const b = breaker(env, "r2");
  if (!b.allow()) {
    throw new StorageUnavailableError(b.retryAfterSeconds(), "breaker open");
  }
  try {
    const value = await withTimeout(op(), r2TimeoutMs(env));
    b.success();
    return value;
  } catch (err) {
    b.failure();
    throw new StorageUnavailableError(b.retryAfterSeconds(), String(err));
  }
}
