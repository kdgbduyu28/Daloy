const buckets = new Map<string, { tokens: number; last: number }>();

/** In-memory token bucket. Returns true when the request may proceed. */
export function tokenBucket(key: string, ratePerSec: number, burst: number, now = Date.now()): boolean {
  const b = buckets.get(key) ?? { tokens: burst, last: now };
  b.tokens = Math.min(burst, b.tokens + ((now - b.last) / 1000) * ratePerSec);
  b.last = now;
  const ok = b.tokens >= 1;
  if (ok) b.tokens -= 1;
  buckets.set(key, b);
  return ok;
}

export function resetRateLimits(): void {
  buckets.clear();
}
