// Request admission: who the client is, and how often it may post. The client's address is the socket's peer, or,
// behind `trustedProxies` reverse proxies (each appending the address it received from to X-Forwarded-For), the entry
// that many from the end; entries before it are client-supplied and never trusted. (Slice B4 hardens this for the
// drip: trusted proxies by peer CIDR, IPv6 per /64.)

export function clientIp(peer: string | null, forwardedFor: string | undefined, trustedProxies: number): string | null {
  if (trustedProxies === 0) return peer;
  const hops = (forwardedFor ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return hops[hops.length - trustedProxies] ?? null;
}

/** A token bucket per key: `perMinute` requests a minute, bursting to as many. Keys idle for a minute are dropped. */
export class RateLimit {
  readonly #buckets = new Map<string, { tokens: number; at: number }>();

  constructor(
    readonly perMinute: number,
    readonly clockMs: () => number = Date.now,
  ) {}

  /** Takes a token for `key`; false if it has none. */
  take(key: string): boolean {
    const now = this.clockMs();
    if (this.#buckets.size > 10_000)
      for (const [k, b] of this.#buckets) if (now - b.at > 60_000) this.#buckets.delete(k);
    const b = this.#buckets.get(key) ?? { tokens: this.perMinute, at: now };
    const tokens = Math.min(this.perMinute, b.tokens + ((now - b.at) / 60_000) * this.perMinute);
    if (tokens < 1) {
      this.#buckets.set(key, { tokens, at: now });
      return false;
    }
    this.#buckets.set(key, { tokens: tokens - 1, at: now });
    return true;
  }
}
