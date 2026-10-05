/**
 * Per-client token bucket for the hosted docs server: `burst` requests at once, refilled at `perSecond`.
 * Keys are client addresses; IPv6 is keyed by its /64 so one subscriber cannot mint unlimited buckets.
 */
import { parseAddr } from './blocklist.js';

/** The bucket key for an address: the IPv4 address itself, the /64 prefix for IPv6. */
export function bucketKey(ip: string): string {
  const a = parseAddr(ip);
  return a?.v === 6 ? `v6:${(a.n >> 64n).toString(16)}` : ip;
}

export class RateLimiter {
  private readonly buckets = new Map<string, { tokens: number; ts: number }>();

  constructor(private readonly burst = 60, private readonly perSecond = 1, private readonly maxEntries = 50_000) {}

  /** Take one token for `key`. Returns 0 when allowed, otherwise the number of seconds to wait. */
  take(key: string, now = Date.now()): number {
    let b = this.buckets.get(key);
    if (!b) {
      if (this.buckets.size >= this.maxEntries) this.evict(now);
      b = { tokens: this.burst, ts: now };
      this.buckets.set(key, b);
    }
    b.tokens = Math.min(this.burst, b.tokens + ((now - b.ts) / 1000) * this.perSecond);
    b.ts = now;
    if (b.tokens < 1) return Math.max(1, Math.ceil((1 - b.tokens) / this.perSecond));
    b.tokens -= 1;
    return 0;
  }

  /** Forget buckets that are full again or idle for longer than `idleMs`; they carry no state worth keeping. */
  sweep(now = Date.now(), idleMs = 120_000): void {
    for (const [k, b] of this.buckets) {
      const tokens = Math.min(this.burst, b.tokens + ((now - b.ts) / 1000) * this.perSecond);
      if (tokens >= this.burst || now - b.ts > idleMs) this.buckets.delete(k);
    }
  }

  /**
   * Make room when the table is full: drop a tenth of the entries, fullest first (a full bucket holds no information)
   * and among equals the least recently seen. Exhausted buckets of active clients are evicted last, so a flood of new
   * addresses cannot reset anyone's limit.
   */
  private evict(now: number): void {
    const n = Math.ceil(this.maxEntries / 10);
    const scored = [...this.buckets.entries()].map(([k, b]) => ({ k, tokens: Math.min(this.burst, b.tokens + ((now - b.ts) / 1000) * this.perSecond), ts: b.ts }));
    scored.sort((x, y) => y.tokens - x.tokens || x.ts - y.ts);
    for (const v of scored.slice(0, n)) this.buckets.delete(v.k);
  }

  get size(): number { return this.buckets.size; }
}
