// WS /v1/live: notifications of the indexer's change stream (changes.ts), by topic. A client subscribes to topics and
// is told which keys changed; it refetches them over REST. Bounded everywhere:
//
//   - connections: at most `maxPerClient` per client key (limits.ts: the peer through trusted proxies, IPv6 per /64),
//     `maxPerSite` per IPv6 /48, and `maxConnections` in all, refused at the upgrade (429 / 503); a browser's upgrade only from an allowed origin
//     (403), as CORS allows its requests;
//   - client messages: at most `maxMessageBytes` (the socket is closed, 1009), JSON `{op, topics}` only;
//   - subscriptions: at most `maxSubscriptions` per connection (beyond: refused with an error message, none added);
//   - idle: the server pings every `idleMs / 2`; a connection that has sent nothing, not even a pong, for `idleMs` is
//     closed (1001);
//   - backpressure: a connection whose unsent output exceeds `maxBufferedBytes`, or whose message the socket dropped,
//     is closed (1013): slow consumers are dropped, never buffered without bound.
//
// Client → server: {"op":"subscribe"|"unsubscribe","topics":[...]}. Server → client: {"type":"subscribed","topics"},
// {"type":"changed","topic","keys"}, {"type":"error","error"}.

import type { Change } from "./changes";
import { siteKey } from "./limits";
import type { Logger } from "./log";

export type LiveOptions = {
  maxPerClient: number;
  /** Connections per IPv6 /48 (limits.ts `siteKey`), across its /64s. */
  maxPerSite: number;
  maxConnections: number;
  maxSubscriptions: number;
  maxMessageBytes: number;
  idleMs: number;
  maxBufferedBytes: number;
  /** Origins a browser may connect from (an upgrade without Origin is not a browser's, and is allowed). */
  origins: readonly string[];
};

export const LIVE_DEFAULTS: Omit<LiveOptions, "origins"> = {
  maxPerClient: 8,
  maxPerSite: 32,
  maxConnections: 2_000,
  maxSubscriptions: 64,
  maxMessageBytes: 4_096,
  idleMs: 60_000,
  maxBufferedBytes: 64 * 1024,
};

/** What a connection carries. */
export type Connection = { client: string; topics: Set<string>; lastSeen: number; open: boolean };

/** The part of Bun's ServerWebSocket the hub uses. */
export interface LiveSocket {
  readonly data: Connection;
  /** Bytes sent (> 0), -1 if queued under backpressure, 0 if dropped. */
  send(message: string): number;
  getBufferedAmount(): number;
  ping(): void;
  close(code?: number, reason?: string): void;
}

const TOPIC = /^(?:(?:feed|round|markets):[A-Za-z0-9._-]{1,64}|market:[1-9A-HJ-NP-Za-km-z]{32,44})$/;

export type Admission = { ok: true; connection: Connection } | { ok: false; status: number; error: string };

export class Live {
  readonly #o: LiveOptions;
  readonly #log: Logger;
  readonly #clock: () => number;
  /** Open or reserved connections per client key and per IPv6 site (`…::/48`). */
  readonly #perClient = new Map<string, number>();
  readonly #sockets = new Set<LiveSocket>();
  readonly #byTopic = new Map<string, Set<LiveSocket>>();
  #reserved = 0;
  #timer: ReturnType<typeof setInterval> | null = null;

  constructor(o: LiveOptions, log: Logger, clockMs: () => number = Date.now) {
    this.#o = o;
    this.#log = log;
    this.#clock = clockMs;
  }

  /** Connections reserved or open. */
  get connections(): number {
    return this.#reserved;
  }

  /**
   * Whether an upgrade may proceed; if so, a connection is reserved for the client (release it with `release` if the
   * upgrade then fails; `closed` releases it once open).
   */
  admit(client: string | null, origin: string | null): Admission {
    if (origin !== null && !this.#o.origins.includes(origin))
      return { ok: false, status: 403, error: "this origin may not connect" };
    if (client === null) return { ok: false, status: 400, error: "the client's address is unknown" };
    const mine = this.#perClient.get(client) ?? 0;
    if (mine >= this.#o.maxPerClient)
      return { ok: false, status: 429, error: `at most ${this.#o.maxPerClient} connections per client address` };
    const site = siteKey(client);
    const ours = site === null ? 0 : (this.#perClient.get(site) ?? 0);
    if (site !== null && ours >= this.#o.maxPerSite)
      return { ok: false, status: 429, error: `at most ${this.#o.maxPerSite} connections per IPv6 /48` };
    if (this.#reserved >= this.#o.maxConnections)
      return { ok: false, status: 503, error: "too many connections; try again later" };
    this.#perClient.set(client, mine + 1);
    if (site !== null) this.#perClient.set(site, ours + 1);
    this.#reserved++;
    return { ok: true, connection: { client, topics: new Set(), lastSeen: this.#clock(), open: true } };
  }

  /** Releases an admitted connection that never opened (or has closed). */
  release(connection: Connection): void {
    if (!connection.open) return;
    connection.open = false;
    this.#reserved--;
    const site = siteKey(connection.client);
    for (const key of site === null ? [connection.client] : [connection.client, site]) {
      const n = (this.#perClient.get(key) ?? 1) - 1;
      if (n > 0) this.#perClient.set(key, n);
      else this.#perClient.delete(key);
    }
  }

  opened(ws: LiveSocket): void {
    ws.data.lastSeen = this.#clock();
    this.#sockets.add(ws);
  }

  closed(ws: LiveSocket): void {
    this.#sockets.delete(ws);
    for (const t of ws.data.topics) this.#unsubscribe(ws, t);
    this.release(ws.data);
  }

  pong(ws: LiveSocket): void {
    ws.data.lastSeen = this.#clock();
  }

  #send(ws: LiveSocket, message: object): void {
    if (!ws.data.open) return;
    const sent = ws.send(JSON.stringify(message));
    if (sent === 0 || (sent === -1 && ws.getBufferedAmount() > this.#o.maxBufferedBytes)) {
      this.#log.warn(`live: dropping a slow consumer (${ws.data.client})`);
      this.#drop(ws, 1013, "slow consumer");
    }
  }

  /** Closes and forgets a connection at once (its close callback then finds nothing left to release). */
  #drop(ws: LiveSocket, code: number, reason: string): void {
    this.closed(ws);
    ws.close(code, reason);
  }

  #unsubscribe(ws: LiveSocket, topic: string): void {
    ws.data.topics.delete(topic);
    const subs = this.#byTopic.get(topic);
    subs?.delete(ws);
    if (subs?.size === 0) this.#byTopic.delete(topic);
  }

  message(ws: LiveSocket, raw: string | Uint8Array): void {
    ws.data.lastSeen = this.#clock();
    const bytes = typeof raw === "string" ? Buffer.byteLength(raw) : raw.byteLength;
    if (bytes > this.#o.maxMessageBytes) return this.#drop(ws, 1009, "message too large");
    let msg: unknown;
    try {
      msg = JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw));
    } catch {
      return this.#send(ws, { type: "error", error: "not JSON" });
    }
    const m = msg as { op?: unknown; topics?: unknown };
    if (
      typeof msg !== "object" ||
      msg === null ||
      (m.op !== "subscribe" && m.op !== "unsubscribe") ||
      !Array.isArray(m.topics) ||
      !m.topics.every((t) => typeof t === "string" && TOPIC.test(t))
    )
      return this.#send(ws, {
        type: "error",
        error:
          'expected {"op":"subscribe"|"unsubscribe","topics":[...]} with topics feed:, round:, markets: or market:',
      });
    const topics = m.topics as string[];
    if (m.op === "unsubscribe") for (const t of topics) this.#unsubscribe(ws, t);
    else {
      const after = new Set([...ws.data.topics, ...topics]);
      if (after.size > this.#o.maxSubscriptions)
        return this.#send(ws, {
          type: "error",
          error: `at most ${this.#o.maxSubscriptions} subscriptions per connection`,
        });
      for (const t of topics) {
        ws.data.topics.add(t);
        let subs = this.#byTopic.get(t);
        if (!subs) this.#byTopic.set(t, (subs = new Set()));
        subs.add(ws);
      }
    }
    this.#send(ws, { type: "subscribed", topics: [...ws.data.topics].sort() });
  }

  /** Tells every subscriber of each changed topic which of its keys changed. */
  publish(changes: readonly Change[]): void {
    const byTopic = new Map<string, string[]>();
    for (const c of changes) {
      if (!this.#byTopic.has(c.topic)) continue;
      const keys = byTopic.get(c.topic) ?? [];
      keys.push(c.key);
      byTopic.set(c.topic, keys);
    }
    for (const [topic, keys] of byTopic)
      for (const ws of [...(this.#byTopic.get(topic) ?? [])]) this.#send(ws, { type: "changed", topic, keys });
  }

  /** Closes connections silent for `idleMs`; pings the others. */
  sweep(): void {
    const now = this.#clock();
    for (const ws of [...this.#sockets]) {
      if (now - ws.data.lastSeen > this.#o.idleMs) this.#drop(ws, 1001, "idle");
      else ws.ping();
    }
  }

  start(): void {
    this.#timer = setInterval(() => this.sweep(), this.#o.idleMs / 2);
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
    for (const ws of [...this.#sockets]) this.#drop(ws, 1001, "server stopping");
  }
}
