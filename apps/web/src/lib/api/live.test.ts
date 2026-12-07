import { describe, expect, test } from "bun:test";
import { liveChannel, liveUrl, type Changed, type SocketLike } from "./live";

class FakeSocket implements SocketLike {
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  readyState = 0;
  sent: unknown[] = [];
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.drop();
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  drop() {
    this.readyState = 3;
    this.onclose?.();
  }
  tell(msg: unknown) {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }
}

function harness() {
  const sockets: FakeSocket[] = [];
  const timers: { fn: () => void; ms: number }[] = [];
  const ch = liveChannel("ws://api/v1/live", {
    connect: () => {
      const s = new FakeSocket();
      sockets.push(s);
      return s;
    },
    setTimer: (fn, ms) => timers.push({ fn, ms }),
    clearTimer: () => {},
    random: () => 1,
  });
  return { ch, sockets, timers };
}

describe("liveChannel", () => {
  test("connects on the first subscription and subscribes every topic once open", () => {
    const { ch, sockets } = harness();
    expect(sockets).toHaveLength(0);
    ch.subscribe("round:tokyo", () => {});
    ch.subscribe("markets:tokyo", () => {});
    expect(sockets).toHaveLength(1);
    expect(ch.state()).toBe("connecting");
    sockets[0]!.open();
    expect(ch.state()).toBe("open");
    expect(sockets[0]!.sent).toEqual([{ op: "subscribe", topics: ["round:tokyo", "markets:tokyo"] }]);
  });

  test("delivers a topic's changed keys only to that topic's listeners", () => {
    const { ch, sockets } = harness();
    const got: [string, Changed][] = [];
    ch.subscribe("round:tokyo", (c) => got.push(["round", c]));
    ch.subscribe("markets:tokyo", (c) => got.push(["markets", c]));
    sockets[0]!.open();
    got.length = 0;
    sockets[0]!.tell({ type: "changed", topic: "round:tokyo", keys: ["R1", "R2"] });
    sockets[0]!.tell({ type: "subscribed", topics: ["round:tokyo"] });
    expect(got).toEqual([["round", ["R1", "R2"]]]);
  });

  test("a drop tells every listener `all`, backs off, and resubscribes after reconnecting", () => {
    const { ch, sockets, timers } = harness();
    const got: Changed[] = [];
    ch.subscribe("round:tokyo", (c) => got.push(c));
    sockets[0]!.open();
    sockets[0]!.drop();
    expect(ch.state()).toBe("down");
    expect(got).toEqual(["all", "all"]); // opened, then dropped
    expect(timers).toHaveLength(1);
    expect(timers[0]!.ms).toBe(1_000);
    timers[0]!.fn();
    sockets[1]!.drop(); // a failed reconnect doubles the ceiling
    expect(timers[1]!.ms).toBe(2_000);
    timers[1]!.fn();
    sockets[2]!.open();
    expect(ch.state()).toBe("open");
    expect(sockets[2]!.sent).toEqual([{ op: "subscribe", topics: ["round:tokyo"] }]);
  });

  test("the last listener of a topic unsubscribes it", () => {
    const { ch, sockets } = harness();
    const a = ch.subscribe("round:tokyo", () => {});
    const b = ch.subscribe("round:tokyo", () => {});
    sockets[0]!.open();
    a();
    expect(sockets[0]!.sent).toHaveLength(1);
    b();
    expect(sockets[0]!.sent.at(-1)).toEqual({ op: "unsubscribe", topics: ["round:tokyo"] });
  });

  test("ignores what is not a notification", () => {
    const { ch, sockets } = harness();
    const got: Changed[] = [];
    ch.subscribe("round:tokyo", (c) => got.push(c));
    sockets[0]!.open();
    got.length = 0;
    sockets[0]!.onmessage?.({ data: "not json" });
    sockets[0]!.tell({ type: "changed", topic: "round:tokyo", keys: "R1" });
    sockets[0]!.tell({ type: "error", error: "x" });
    expect(got).toEqual([]);
  });
});

test("liveUrl swaps the scheme", () => {
  expect(liveUrl("http://localhost:8787")).toBe("ws://localhost:8787/v1/live");
  expect(liveUrl("https://api.example.com/")).toBe("wss://api.example.com/v1/live");
});
