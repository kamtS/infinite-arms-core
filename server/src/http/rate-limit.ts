const MAX_CLIENTS = 4096;

export interface SlidingWindowLimiterOptions {
  maxClients?: number;
  /**
   * Behavior when the tracked-client table is full:
   * - `"reject"` (default): fail closed for unknown keys (appropriate for intake endpoints like `enrol`).
   * - `"evict_oldest"`: evict the least-recently-active key on write and never lock out 0-hit keys
   *   (appropriate for failure trackers so attackers cannot lock out innocent authenticated clients).
   */
  onTableFull?: "reject" | "evict_oldest";
}

export interface SlidingWindowLimiter {
  /** Check whether `key` is currently at or above the window limit without recording a hit. */
  isLimited(key: string, now?: number): boolean;
  /** Record a hit for `key`. Returns false if the client bucket could not be created because the table is full. */
  record(key: string, now?: number): boolean;
  /** Check and record a hit atomically. Returns true if allowed, false if rate-limited. */
  allow(key: string, now?: number): boolean;
  /** Whole seconds (at least 1) until the next slot in the window opens for `key`. */
  retryAfterSeconds(key: string, now?: number): number;
}

/** Keep a sliding window per client key, bounded by both the client table size and per-key hit cap. */
export function createSlidingWindowLimiter(
  max: number,
  windowMs: number,
  options: number | SlidingWindowLimiterOptions = {}
): SlidingWindowLimiter {
  const maxClients = typeof options === "number" ? options : (options.maxClients ?? MAX_CLIENTS);
  const onTableFull = typeof options === "number" ? "reject" : (options.onTableFull ?? "reject");
  if (!Number.isSafeInteger(max) || max < 0 ||
      !Number.isSafeInteger(windowMs) || windowMs <= 0 ||
      !Number.isSafeInteger(maxClients) || maxClients <= 0) {
    throw new RangeError("Invalid rate limit configuration.");
  }

  const hits = new Map<string, number[]>();
  let lastNow = 0;

  function prune(now: number): number {
    // Keep expiry order if the system clock moves backwards.
    lastNow = Math.max(now, lastNow);
    const cutoff = lastNow - windowMs;
    for (const [client, stamps] of hits) {
      if (stamps[stamps.length - 1]! > cutoff) break;
      hits.delete(client);
    }
    return cutoff;
  }

  function activeStamps(key: string, cutoff: number): number[] | undefined {
    const previous = hits.get(key);
    if (!previous) return undefined;
    const recent = previous.filter((stamp) => stamp > cutoff);
    if (recent.length === 0) {
      hits.delete(key);
      return undefined;
    }
    if (recent.length !== previous.length) hits.set(key, recent);
    return recent;
  }

  function makeRoomForNewKey(): boolean {
    if (hits.size < maxClients) return true;
    if (onTableFull === "evict_oldest") {
      const oldestKey = hits.keys().next().value;
      if (oldestKey !== undefined) hits.delete(oldestKey);
      return true;
    }
    return false;
  }

  return {
    isLimited(key: string, now = Date.now()): boolean {
      const cutoff = prune(now);
      if (max === 0) return true;
      const recent = activeStamps(key, cutoff);
      if (!recent) return onTableFull === "reject" && hits.size >= maxClients;
      return recent.length >= max;
    },

    record(key: string, now = Date.now()): boolean {
      const cutoff = prune(now);
      if (max === 0) return false;
      const recent = activeStamps(key, cutoff);
      if (!recent && !makeRoomForNewKey()) return false;
      const next = recent ? [...recent, lastNow].slice(-max) : [lastNow];
      // Keep the map ordered by most recent activity so expired buckets sit at the front.
      hits.delete(key);
      hits.set(key, next);
      return true;
    },

    allow(key: string, now = Date.now()): boolean {
      const cutoff = prune(now);
      if (max === 0) return false;
      const recent = activeStamps(key, cutoff);
      if (recent && recent.length >= max) return false;
      if (!recent && !makeRoomForNewKey()) return false;
      const next = recent ? [...recent, lastNow] : [lastNow];
      hits.delete(key);
      hits.set(key, next);
      return true;
    },

    retryAfterSeconds(key: string, now = Date.now()): number {
      const cutoff = prune(now);
      const recent = activeStamps(key, cutoff);
      if (!recent || max === 0 || recent.length < max) {
        return Math.max(1, Math.ceil(windowMs / 1000));
      }
      const oldestBlocking = recent[recent.length - max]!;
      return Math.max(1, Math.ceil((oldestBlocking + windowMs - lastNow) / 1000));
    }
  };
}
