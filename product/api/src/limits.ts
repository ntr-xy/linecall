// Request admission: who the client is, and how often it may do something.
//
// The client is identified by an address derived from the socket's peer only. X-Forwarded-For is read only while the
// address in hand is a trusted reverse proxy (by CIDR, `PARALLAX_TRUSTED_PROXIES`): starting from the peer, each
// trusted hop is replaced by the entry it appended (the rightmost not yet used), and the first address that is not a
// trusted proxy is the client. Entries left of it were written by the client and are never read; a request whose peer
// is not a trusted proxy has its X-Forwarded-For ignored entirely. An entry that is not a bare IP address stops the
// walk at the trusted hop that passed it (that proxy, not a claim, is then the client: limits only get stricter).
//
// The client's key groups IPv6 by its /64 (one subscriber's allocation: an address per request costs nothing within
// it) and IPv4 by address; an IPv4-mapped IPv6 peer (`::ffff:a.b.c.d`, what a dual-stack socket reports) is IPv4.
// An IPv6 client is also counted by its /48 (its site: a subscriber often holds 65,536 /64s), under a wider cap, so
// rotating /64s within one allocation does not multiply a limit without bound.

export type Ip = { v: 4 | 6; bytes: Uint8Array };

function parseV4(s: string): Uint8Array | null {
  const parts = s.split(".");
  if (parts.length !== 4) return null;
  const out = new Uint8Array(4);
  for (let i = 0; i < 4; i++) {
    const p = parts[i]!;
    // No leading zeros: "010" is octal to some parsers and decimal to others.
    if (!/^(0|[1-9]\d{0,2})$/.test(p) || Number(p) > 255) return null;
    out[i] = Number(p);
  }
  return out;
}

function parseV6(s: string): Uint8Array | null {
  if (!/^[0-9a-fA-F:.]+$/.test(s)) return null;
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const groups = (h: string): number[] | null => {
    if (h === "") return [];
    const out: number[] = [];
    const parts = h.split(":");
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i]!;
      if (i === parts.length - 1 && p.includes(".")) {
        const v4 = parseV4(p);
        if (!v4) return null;
        out.push((v4[0]! << 8) | v4[1]!, (v4[2]! << 8) | v4[3]!);
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/.test(p)) return null;
        out.push(parseInt(p, 16));
      }
    }
    return out;
  };
  const head = groups(halves[0]!);
  const tail = halves.length === 2 ? groups(halves[1]!) : [];
  if (!head || !tail) return null;
  const missing = 8 - head.length - tail.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return null;
  const all = [...head, ...Array<number>(halves.length === 2 ? missing : 0).fill(0), ...tail];
  const out = new Uint8Array(16);
  all.forEach((g, i) => {
    out[2 * i] = g >> 8;
    out[2 * i + 1] = g & 0xff;
  });
  return out;
}

const MAPPED_V4_PREFIX = Uint8Array.from([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff]);

/** A bare IPv4 or IPv6 address (no port, brackets or zone); IPv4-mapped IPv6 as IPv4. Null if it is not one. */
export function parseIp(text: string): Ip | null {
  const s = text.trim();
  if (s.includes(":")) {
    const bytes = parseV6(s);
    if (!bytes) return null;
    if (MAPPED_V4_PREFIX.every((b, i) => bytes[i] === b)) return { v: 4, bytes: bytes.slice(12) };
    return { v: 6, bytes };
  }
  const bytes = parseV4(s);
  return bytes && { v: 4, bytes };
}

export type Cidr = { v: 4 | 6; bytes: Uint8Array; bits: number };

/** `a.b.c.d/n`, `x:y::/n`, or a bare address (all its bits). Throws on anything else (configuration). */
export function parseCidr(text: string): Cidr {
  const [addr, bits, ...rest] = text.trim().split("/");
  const ip = parseIp(addr ?? "");
  const max = ip?.v === 4 ? 32 : 128;
  const n = bits === undefined ? max : /^\d{1,3}$/.test(bits) ? Number(bits) : NaN;
  if (!ip || rest.length > 0 || !(n >= 0 && n <= max)) throw new Error(`not a CIDR: ${text}`);
  return { ...ip, bits: n };
}

export function inCidr(ip: Ip, cidr: Cidr): boolean {
  if (ip.v !== cidr.v) return false;
  for (let bit = 0; bit < cidr.bits; bit += 8) {
    const mask = cidr.bits - bit >= 8 ? 0xff : (0xff << (8 - (cidr.bits - bit))) & 0xff;
    if ((ip.bytes[bit / 8]! & mask) !== (cidr.bytes[bit / 8]! & mask)) return false;
  }
  return true;
}

/** The key limits count by: an IPv4 address, or an IPv6 address's /64 (`2001:db8:0:1::/64`). */
export function clientKey(ip: Ip): string {
  if (ip.v === 4) return ip.bytes.join(".");
  const groups = Array.from({ length: 4 }, (_, i) => ((ip.bytes[2 * i]! << 8) | ip.bytes[2 * i + 1]!).toString(16));
  return `${groups.join(":")}::/64`;
}

/**
 * The site an IPv6 client key (`a:b:c:d::/64`) belongs to, its /48 (`a:b:c::/48`), counted under a wider cap alongside
 * it; null for an IPv4 key (no wider grouping).
 */
export function siteKey(key: string): string | null {
  if (!key.endsWith("::/64")) return null;
  return `${key.slice(0, -"::/64".length).split(":").slice(0, 3).join(":")}::/48`;
}

/** A SQL LIKE pattern matching every /64 client key of an IPv6 site (`a:b:c::/48` → `a:b:c:%`). */
export function siteLike(site: string): string {
  return `${site.slice(0, -"::/48".length)}:%`;
}

/**
 * The client's key (see the header): from the socket peer, reading X-Forwarded-For only through trusted proxies. Null
 * when the peer is unknown or not an IP address.
 */
export function clientAddress(
  peer: string | null,
  forwardedFor: string | undefined,
  trustedProxies: readonly Cidr[],
): string | null {
  let current = peer === null ? null : parseIp(peer);
  if (!current) return null;
  const hops = forwardedFor === undefined ? [] : forwardedFor.split(",");
  const trusted = (ip: Ip) => trustedProxies.some((c) => inCidr(ip, c));
  while (trusted(current) && hops.length > 0) {
    const next = parseIp(hops.pop()!);
    if (!next) break;
    current = next;
  }
  return clientKey(current);
}

/**
 * A token bucket per key: `perMinute` requests a minute, bursting to as many. A bucket untouched for a minute is full
 * again, so it is dropped: buckets are kept in the order last touched, and the stale ones at the front are dropped on
 * each take (amortized O(1); never a scan of every key).
 */
export class RateLimit {
  readonly #buckets = new Map<string, { tokens: number; at: number }>();

  constructor(
    readonly perMinute: number,
    readonly clockMs: () => number = Date.now,
  ) {}

  /** Keys held (tests). */
  get size(): number {
    return this.#buckets.size;
  }

  /** Takes a token for `key`; false if it has none. */
  take(key: string): boolean {
    const now = this.clockMs();
    for (const [k, b] of this.#buckets) {
      if (now - b.at < 60_000) break;
      this.#buckets.delete(k);
    }
    const b = this.#buckets.get(key) ?? { tokens: this.perMinute, at: now };
    const tokens = Math.min(this.perMinute, b.tokens + ((now - b.at) / 60_000) * this.perMinute);
    // Re-inserted, so the map stays in the order last touched.
    this.#buckets.delete(key);
    if (tokens < 1) {
      this.#buckets.set(key, { tokens, at: now });
      return false;
    }
    this.#buckets.set(key, { tokens: tokens - 1, at: now });
    return true;
  }
}
