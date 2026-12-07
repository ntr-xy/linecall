import { describe, expect, test } from "bun:test";
import type { Market, RoundSummary } from "../api/types";
import { marketOn, stageOf } from "./stage";

const W = 1_796_461_200;
const round = (over: Partial<RoundSummary>): RoundSummary => ({
  address: "R",
  feed: "F",
  feedName: "tokyo-yasukuni",
  windowStart: W,
  specHash: "0".repeat(64),
  source: { platform: "youtube", id: "x", locator: "youtube:x" },
  commitStart: W + 90,
  commitEnd: W + 570,
  revealEnd: W + 690,
  phase: "open",
  outcome: { kind: "pending" },
  closed: false,
  ...over,
});
const market = (over: Partial<Market>): Market => ({
  address: "M",
  pmAmmMarket: "P",
  feed: "F",
  feedName: "tokyo-yasukuni",
  specHash: "0".repeat(64),
  threshold: "41",
  windowStart: W,
  attempts: 1,
  maxAttempts: 12,
  status: "unresolved",
  opened: { marketId: "1", round: "R", windowStart: W, initialPriceBps: 5000, tx: { signature: "s", slot: 1, at: 1 } },
  resolved: null,
  pmAmm: { endTs: W, resolved: false, winningSide: 0, totalLpShares: "1", priceBps: 5800 },
  trades: 0,
  volume: "0",
  ...over,
});
const base = { windowSecs: 60, quorum: 2 };

describe("stage", () => {
  test("trading only while a market on this window can trade, before the window", () => {
    expect(stageOf({ ...base, round: round({}), market: market({}), now: W - 10 })).toEqual({
      kind: "trading",
      startsAt: W,
      priceBps: 5800,
    });
    expect(stageOf({ ...base, round: round({}), market: undefined, now: W - 10 }).kind).toBe("upcoming");
    const noPrice = market({
      pmAmm: { endTs: W, resolved: false, winningSide: 0, totalLpShares: "1", priceBps: null },
    });
    expect(stageOf({ ...base, round: round({}), market: noPrice, now: W - 10 }).kind).toBe("upcoming");
  });
  test("the minute plays for windowSecs, then verifiers read it", () => {
    const r = round({ phase: "observing" });
    expect(stageOf({ ...base, round: r, market: undefined, now: W + 59 })).toEqual({
      kind: "live",
      startsAt: W,
      endsAt: W + 60,
    });
    expect(stageOf({ ...base, round: r, market: undefined, now: W + 60 })).toEqual({
      kind: "reading",
      commitsFrom: W + 90,
    });
  });
  test("final: YES iff the value is over the line", () => {
    const fin = (v: string) =>
      round({ phase: "final", outcome: { kind: "final", value: v, evidenceRoot: "0".repeat(64) } });
    expect(stageOf({ ...base, round: fin("42"), market: market({}), now: W + 900 })).toEqual({
      kind: "final",
      value: 42,
      result: { outcome: "yes", threshold: 41 },
    });
    expect(stageOf({ ...base, round: fin("41"), market: market({}), now: W + 900 })).toEqual({
      kind: "final",
      value: 41,
      result: { outcome: "no", threshold: 41 },
    });
    expect(stageOf({ ...base, round: fin("41"), market: undefined, now: W + 900 })).toEqual({
      kind: "final",
      value: 41,
      result: null,
    });
  });
  test("void: the market rolls to the next window, or resolved NO after its last attempt", () => {
    const failed = round({ phase: "failed", outcome: { kind: "failed", reason: "majorityNotOk" } });
    expect(
      stageOf({ ...base, round: failed, market: market({ windowStart: W + 900, attempts: 2 }), now: W + 900 }),
    ).toEqual({
      kind: "void",
      reason: "majorityNotOk",
      roll: { to: W + 900, attempt: 2, maxAttempts: 12 },
    });
    const dead = market({
      status: "no",
      attempts: 12,
      resolved: { outcome: "no", value: null, attempts: 12, tx: { signature: "s", slot: 1, at: 1 } },
    });
    expect(stageOf({ ...base, round: failed, market: dead, now: W + 900 })).toEqual({
      kind: "void",
      reason: "majorityNotOk",
      roll: { resolvedNo: true, maxAttempts: 12 },
    });
  });
  test("a market followed every window from its opening one to the one it follows now", () => {
    const rolled = market({ windowStart: W + 1800 });
    expect(marketOn([rolled], "F", W)).toBe(rolled);
    expect(marketOn([rolled], "F", W + 900)).toBe(rolled);
    expect(marketOn([rolled], "F", W + 2700)).toBeUndefined();
    expect(marketOn([rolled], "G", W)).toBeUndefined();
  });
});
