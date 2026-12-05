// WS /v1/live. The hub with fake sockets: admission (origin, per-client and global caps, release), subscriptions and
// their cap, client message limits, routing of changes, backpressure (slow consumers dropped) and idleness. Then over a
// real server: refusals at the upgrade, an oversized message, a raw client that never answers pings (closed idle) and
// one that stops reading (dropped, not buffered), and the indexer's change stream end to end.

import { describe, expect, test } from "bun:test";
import { connect, type Socket } from "node:net";
import { LIVE_DEFAULTS, Live, type Connection, type LiveOptions, type LiveSocket } from "../src/live";
import { quiet, bareApp, indexed } from "./harness";
import { serve } from "../src/server";
import { FEED_NAME, USDC, window, world } from "./world";
import { Reveal } from "@parallax/core";
import { ROOT } from "./world";

const ORIGIN = "https://parallax.example";
const MARKET = "So11111111111111111111111111111111111111112";

class FakeSocket implements LiveSocket {
  sent: any[] = [];
  pings = 0;
  closedWith: null | [number, string] = null;
  buffered = 0;
  /** What send returns: bytes, -1 (queued under backpressure) or 0 (dropped). */
  result = 1;
  constructor(
    readonly data: Connection,
    readonly live: Live,
  ) {}
  send(m: string): number {
    this.sent.push(JSON.parse(m));
    return this.result;
  }
  getBufferedAmount(): number {
    return this.buffered;
  }
  ping(): void {
    this.pings++;
  }
  close(code = 1000, reason = ""): void {
    this.closedWith = [code, reason];
    this.live.closed(this);
  }
}

function hub(o: Partial<LiveOptions> = {}) {
  const clock = { ms: 0 };
  const live = new Live({ ...LIVE_DEFAULTS, origins: [ORIGIN], ...o }, quiet, () => clock.ms);
  /** An admitted, open fake socket for `client`. */
  const socket = (client = "203.0.113.7") => {
    const a = live.admit(client, null);
    if (!a.ok) throw new Error(a.error);
    const ws = new FakeSocket(a.connection, live);
    live.opened(ws);
    return ws;
  };
  const say = (ws: LiveSocket, m: unknown) => live.message(ws, typeof m === "string" ? m : JSON.stringify(m));
  return { live, clock, socket, say };
}

describe("the hub", () => {
  test("admission: browser origins, per-client and global caps; closing frees the slot", () => {
    const { live } = hub({ maxPerClient: 2, maxConnections: 4 });
    expect(live.admit("203.0.113.7", "https://evil.example")).toMatchObject({ ok: false, status: 403 });
    expect(live.admit(null, null)).toMatchObject({ ok: false, status: 400 });
    const a = live.admit("203.0.113.7", ORIGIN);
    const b = live.admit("203.0.113.7", null);
    expect([a.ok, b.ok]).toEqual([true, true]);
    expect(live.admit("203.0.113.7", null)).toMatchObject({ ok: false, status: 429 });
    expect(live.admit("2001:db8:0:0::/64", null).ok).toBe(true);
    expect(live.admit("198.51.100.1", null).ok).toBe(true);
    expect(live.admit("198.51.100.2", null)).toMatchObject({ ok: false, status: 503 });
    live.release((a as { connection: Connection }).connection);
    // Releasing twice releases once.
    live.release((a as { connection: Connection }).connection);
    expect(live.connections).toBe(3);
    expect(live.admit("203.0.113.7", null).ok).toBe(true);
    expect(live.admit("203.0.113.7", null)).toMatchObject({ ok: false, status: 429 });
  });

  test("admission: an IPv6 /48 is capped across its /64s; closing frees both counts", () => {
    const { live } = hub({ maxPerClient: 2, maxPerSite: 3 });
    const a = live.admit("2001:db8:1:1::/64", null);
    expect(live.admit("2001:db8:1:1::/64", null).ok).toBe(true);
    expect(live.admit("2001:db8:1:2::/64", null).ok).toBe(true);
    expect(live.admit("2001:db8:1:3::/64", null)).toMatchObject({
      ok: false,
      status: 429,
      error: expect.stringContaining("/48"),
    });
    // Another site, and IPv4, are not counted with it.
    expect(live.admit("2001:db8:2:1::/64", null).ok).toBe(true);
    expect(live.admit("203.0.113.7", null).ok).toBe(true);
    live.release((a as { connection: Connection }).connection);
    expect(live.admit("2001:db8:1:3::/64", null).ok).toBe(true);
    expect(live.admit("2001:db8:1:4::/64", null)).toMatchObject({ ok: false, status: 429 });
  });

  test("subscriptions: valid topics only, capped per connection; changes reach their subscribers only", () => {
    const { live, socket, say } = hub({ maxSubscriptions: 3 });
    const a = socket();
    const b = socket("198.51.100.1");
    say(a, { op: "subscribe", topics: [`round:${FEED_NAME}`, `market:${MARKET}`] });
    expect(a.sent.at(-1)).toEqual({ type: "subscribed", topics: [`market:${MARKET}`, `round:${FEED_NAME}`] });
    say(a, { op: "subscribe", topics: ["feed:a", "feed:b"] });
    expect(a.sent.at(-1)).toMatchObject({ type: "error", error: expect.stringContaining("at most 3") });
    say(a, { op: "subscribe", topics: ["rounds:x"] });
    say(a, { op: "subscribe", topics: ["market:not-base58!"] });
    say(a, "not json");
    say(a, { op: "subscribe", topics: "feed:a" });
    expect(a.sent.slice(-4).map((m) => m.type)).toEqual(["error", "error", "error", "error"]);
    say(b, { op: "subscribe", topics: [`markets:${FEED_NAME}`] });

    live.publish([
      { topic: `round:${FEED_NAME}`, key: "R1" },
      { topic: `round:${FEED_NAME}`, key: "R2" },
      { topic: `markets:${FEED_NAME}`, key: MARKET },
      { topic: `market:${MARKET}`, key: MARKET },
      { topic: "feed:other", key: "F" },
    ]);
    expect(a.sent.filter((m) => m.type === "changed")).toEqual([
      { type: "changed", topic: `round:${FEED_NAME}`, keys: ["R1", "R2"] },
      { type: "changed", topic: `market:${MARKET}`, keys: [MARKET] },
    ]);
    expect(b.sent.filter((m) => m.type === "changed")).toEqual([
      { type: "changed", topic: `markets:${FEED_NAME}`, keys: [MARKET] },
    ]);
    say(a, { op: "unsubscribe", topics: [`round:${FEED_NAME}`] });
    live.publish([{ topic: `round:${FEED_NAME}`, key: "R3" }]);
    expect(a.sent.filter((m) => m.type === "changed")).toHaveLength(2);
  });

  test("a client message over the size limit closes the connection", () => {
    const { live, socket, say } = hub({ maxMessageBytes: 64 });
    const a = socket();
    say(a, { op: "subscribe", topics: ["feed:" + "x".repeat(60)] });
    expect(a.closedWith).toEqual([1009, "message too large"]);
    expect(live.connections).toBe(0);
  });

  test("backpressure: a consumer over its buffer, or whose message was dropped, is closed and forgotten", () => {
    const { live, socket, say } = hub({ maxBufferedBytes: 1_000 });
    const slow = socket();
    const dropped = socket("198.51.100.1");
    const fine = socket("198.51.100.2");
    for (const ws of [slow, dropped, fine]) say(ws, { op: "subscribe", topics: ["feed:f"] });
    slow.result = -1;
    slow.buffered = 999;
    fine.result = -1;
    fine.buffered = 10;
    live.publish([{ topic: "feed:f", key: "1" }]);
    expect(slow.closedWith).toBeNull();
    slow.buffered = 1_001;
    dropped.result = 0;
    live.publish([{ topic: "feed:f", key: "2" }]);
    expect(slow.closedWith).toEqual([1013, "slow consumer"]);
    expect(dropped.closedWith).toEqual([1013, "slow consumer"]);
    expect(fine.closedWith).toBeNull();
    const before = slow.sent.length;
    live.publish([{ topic: "feed:f", key: "3" }]);
    expect(slow.sent.length).toBe(before);
    expect(fine.sent.filter((m) => m.type === "changed")).toHaveLength(3);
    expect(live.connections).toBe(1);
  });

  test("idle: pinged while alive; closed once silent (no message, no pong) for idleMs", () => {
    const { live, clock, socket, say } = hub({ idleMs: 1_000 });
    const talks = socket();
    const pongs = socket("198.51.100.1");
    const silent = socket("198.51.100.2");
    clock.ms = 600;
    say(talks, { op: "subscribe", topics: ["feed:f"] });
    live.pong(pongs);
    live.sweep();
    expect([talks.pings, pongs.pings, silent.pings]).toEqual([1, 1, 1]);
    clock.ms = 1_200;
    live.sweep();
    expect(silent.closedWith).toEqual([1001, "idle"]);
    expect([talks.closedWith, pongs.closedWith]).toEqual([null, null]);
    clock.ms = 1_700;
    live.sweep();
    expect(talks.closedWith).toEqual([1001, "idle"]);
    expect(live.connections).toBe(0);
  });
});

/** A server with the hub over an app; `ws` connects a WebSocket client. */
function server(o: Partial<LiveOptions> = {}, app = bareApp().app) {
  const liveOptions = { ...LIVE_DEFAULTS, origins: [ORIGIN], ...o };
  const live = new Live(liveOptions, quiet);
  const srv = serve({ port: 0, hostname: "127.0.0.1", app, live, liveOptions, trustedProxies: [] });
  const url = `ws://127.0.0.1:${srv.port}/v1/live`;
  const messages: any[][] = [];
  const ws = (headers: Record<string, string> = {}) =>
    new Promise<{ socket: WebSocket; got: any[]; closed: Promise<number> }>((resolve, reject) => {
      const socket = new WebSocket(url, { headers } as never);
      const got: any[] = [];
      messages.push(got);
      const closed = new Promise<number>((r) => socket.addEventListener("close", (e) => r(e.code)));
      socket.addEventListener("message", (e) => got.push(JSON.parse(String(e.data))));
      socket.addEventListener("open", () => resolve({ socket, got, closed }));
      socket.addEventListener("error", () => reject(new Error("refused")));
    });
  return { live, srv, url, ws, port: srv.port };
}

const until = async (cond: () => boolean, ms = 3_000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out");
    await Bun.sleep(10);
  }
};

/** A WebSocket client by hand over TCP: it answers no pings and reads only when told. */
async function rawClient(port: number) {
  const socket: Socket = connect(port, "127.0.0.1");
  await new Promise((r) => socket.once("connect", r));
  let received = "";
  socket.on("data", (d) => (received += d.toString("latin1")));
  let closed = false;
  socket.on("close", () => (closed = true));
  socket.write(
    "GET /v1/live HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
      "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n",
  );
  await until(() => received.includes("\r\n\r\n"));
  expect(received.startsWith("HTTP/1.1 101")).toBe(true);
  /** One masked text frame. */
  const send = (text: string) => {
    const payload = Buffer.from(text);
    const mask = Buffer.from([1, 2, 3, 4]);
    const masked = payload.map((b, i) => b ^ mask[i % 4]!);
    socket.write(Buffer.concat([Buffer.from([0x81, 0x80 | payload.length]), mask, masked]));
  };
  return { socket, send, closed: () => closed, received: () => received };
}

describe("over a server", () => {
  test("refusals at the upgrade: not an upgrade, a foreign origin, the per-client cap; an oversized message", async () => {
    const s = server({ maxPerClient: 2, maxMessageBytes: 256 });
    const plain = await fetch(`http://127.0.0.1:${s.port}/v1/live`);
    expect(plain.status).toBe(426);
    expect(await plain.json()).toMatchObject({ error: expect.any(String) });
    await expect(s.ws({ Origin: "https://evil.example" })).rejects.toThrow("refused");
    const a = await s.ws({ Origin: ORIGIN });
    const b = await s.ws();
    await expect(s.ws()).rejects.toThrow("refused");
    expect(s.live.connections).toBe(2);
    a.socket.send(JSON.stringify({ op: "subscribe", topics: ["feed:" + "x".repeat(300)] }));
    expect(await a.closed).toBe(1009);
    await until(() => s.live.connections === 1);
    const c = await s.ws();
    c.socket.close();
    b.socket.close();
    await until(() => s.live.connections === 0);
    s.srv.stop(true);
  });

  test("a client that answers no pings is closed idle; one that stops reading is dropped, not buffered", async () => {
    const s = server({ idleMs: 300, maxBufferedBytes: 64 * 1024 });
    s.live.start();
    const idle = await rawClient(s.port!);
    await until(() => s.live.connections === 1);
    await until(idle.closed, 2_000);
    expect(s.live.connections).toBe(0);
    s.live.stop();

    const t = server({ idleMs: 60_000, maxBufferedBytes: 64 * 1024 });
    const slow = await rawClient(t.port!);
    slow.send(JSON.stringify({ op: "subscribe", topics: ["feed:f"] }));
    await until(() => slow.received().includes("subscribed"));
    slow.socket.pause();
    const keys = Array.from({ length: 500 }, (_, i) => `${i}`.padStart(44, "k"));
    for (let i = 0; i < 2_000 && t.live.connections > 0; i++)
      t.live.publish(keys.map((key) => ({ topic: "feed:f", key })));
    expect(t.live.connections).toBe(0);
    t.srv.stop(true);
  }, 20_000);

  test("the indexer's change stream reaches subscribers by topic", async () => {
    const w = await world();
    const r = await w.round(window(3));
    const m = await w.market(r, 11n, 45n);
    const ix = indexed(w);
    await ix.indexer.sync();
    const s = server({}, ix.app);
    const unsubscribe = ix.indexer.onChange((changes) => s.live.publish(changes));
    const c = await s.ws();
    c.socket.send(
      JSON.stringify({
        op: "subscribe",
        topics: [`round:${FEED_NAME}`, `market:${m.market.toBase58()}`, `markets:${FEED_NAME}`, "feed:nope"],
      }),
    );
    await until(() => c.got.some((x) => x.type === "subscribed"));

    // Nothing changed: nothing is sent.
    await ix.indexer.sync();
    await Bun.sleep(50);
    expect(c.got.filter((x) => x.type === "changed")).toEqual([]);

    // A trade on the market, then a commit on the round.
    const t = await w.trader([m.pmAmmMarket]);
    await w.swap(t, m.pmAmmMarket, "usdcToYes", USDC);
    await ix.indexer.sync();
    await until(() => c.got.some((x) => x.topic === `markets:${FEED_NAME}`));
    await Bun.sleep(50);
    expect(c.got.filter((x) => x.type === "changed").sort((a, b) => a.topic.localeCompare(b.topic))).toEqual([
      { type: "changed", topic: `market:${m.market.toBase58()}`, keys: [m.market.toBase58()] },
      { type: "changed", topic: `markets:${FEED_NAME}`, keys: [m.market.toBase58()] },
    ]);
    c.got.length = 0;
    const ra = await w.roundAccount(r);
    w.chain.setTime(Number(ra.commitStart));
    await w.chain.send([await w.commit(r, 0, Reveal.of(50n, ROOT, "ok"))], [w.verifiers[0]!.authority]);
    await ix.indexer.sync();
    await until(() => c.got.some((x) => x.topic === `round:${FEED_NAME}`));
    await Bun.sleep(50);
    expect(c.got.filter((x) => x.type === "changed")).toEqual([
      { type: "changed", topic: `round:${FEED_NAME}`, keys: [r.toBase58()] },
    ]);
    unsubscribe();
    c.socket.close();
    s.srv.stop(true);
  }, 120_000);
});
