/**
 * Minimal in-memory sliding-window rate limiter (per process), carried over from the v0
 * relay. It is the abuse brake in front of the per-identity quota (which lives in the
 * database); a shared store is the follow-up for multi-instance deployments.
 */
type Window = number[];

export type RateLimit = { max: number; windowMs: number };

/** Defaults for LITE_GATEWAY_RATE_LIMIT_IP / _CLIENT / _WINDOW_S (config.ts). */
export const DEFAULT_LIMITS: Record<'ip' | 'client', RateLimit> = {
  ip: { max: 20, windowMs: 10 * 60_000 },
  client: { max: 5, windowMs: 10 * 60_000 }
};

export class RateLimiter {
  private readonly buckets = new Map<string, Window>();

  /** Returns true if the key is within its limit (and records the hit). */
  allow(key: string, limit: RateLimit, nowMs = Date.now()): boolean {
    const since = nowMs - limit.windowMs;
    const hits = (this.buckets.get(key) ?? []).filter((t) => t > since);
    if (hits.length >= limit.max) {
      this.buckets.set(key, hits);
      return false;
    }
    hits.push(nowMs);
    this.buckets.set(key, hits);
    if (this.buckets.size > 10_000) this.sweep(since);
    return true;
  }

  private sweep(since: number): void {
    for (const [key, hits] of this.buckets) {
      const live = hits.filter((t) => t > since);
      if (live.length === 0) this.buckets.delete(key);
      else this.buckets.set(key, live);
    }
  }
}
