const MAX_CLIENTS = 4096;

/** Keep a sliding window per client, bounded by both the client and hit limits. */
export function createSupportRateLimiter(max: number, windowMs: number, maxClients = MAX_CLIENTS) {
  if (!Number.isSafeInteger(max) || max < 0 ||
      !Number.isSafeInteger(windowMs) || windowMs <= 0 ||
      !Number.isSafeInteger(maxClients) || maxClients <= 0) {
    throw new RangeError("Invalid support rate limit configuration.");
  }

  const hits = new Map<string, number[]>();
  let lastNow = 0;
  return (key: string, now = Date.now()): boolean => {
    // Keep expiry order if the system clock moves backwards.
    lastNow = Math.max(now, lastNow);
    const cutoff = lastNow - windowMs;
    for (const [client, stamps] of hits) {
      if (stamps[stamps.length - 1]! > cutoff) break;
      hits.delete(client);
    }

    const previous = hits.get(key);
    if ((!previous && hits.size >= maxClients) || max === 0) return false;

    const recent = previous?.filter((stamp) => stamp > cutoff) ?? [];
    if (recent.length >= max) return false;

    // Move the bucket to the end in order of most recent accepted request.
    recent.push(lastNow);
    hits.delete(key);
    hits.set(key, recent);
    return true;
  };
}
