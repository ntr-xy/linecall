import { describe, expect, test } from "bun:test";
import type { Health } from "../api/types";
import { healthLine } from "./health";
import { feedTopics, invalidations } from "./liveUpdates";

describe("invalidations", () => {
  test("a feed's topics cover its account, rounds and markets", () => {
    expect(feedTopics("tokyo")).toEqual(["feed:tokyo", "round:tokyo", "markets:tokyo"]);
  });

  test("a round change refetches the feed's rounds and that round's detail and readings", () => {
    expect(invalidations("round:tokyo", ["R1"])).toEqual([
      ["rounds", "tokyo"],
      ["round", "R1"],
      ["readings", "R1"],
    ]);
  });

  test("`all` refetches every query of the kind", () => {
    expect(invalidations("round:tokyo", "all")).toEqual([["rounds", "tokyo"], ["round"], ["readings"]]);
    expect(invalidations("markets:tokyo", "all")).toContainEqual(["trades"]);
  });

  test("a market change refetches markets, its plays, its quotes and everything computed from positions", () => {
    expect(invalidations("markets:tokyo", ["M1"])).toEqual([
      ["markets"],
      ["trades", "M1"],
      ["quote", "M1"],
      ["wallet"],
      ["leaderboard"],
      ["stats"],
    ]);
  });

  test("a feed change refetches the feed lists", () => {
    expect(invalidations("feed:tokyo", ["F"])).toEqual([["feeds"], ["feed", "tokyo"]]);
  });
});

describe("healthLine", () => {
  const pass = (at: number | null, ok = true, error: string | null = null) => ({ at, ok, error });
  const health = (h: Partial<Health>): Health => ({
    ok: false,
    now: 1_000,
    reconcile: pass(990),
    history: pass(995),
    programs: pass(900),
    halts: [],
    ...h,
  });

  test("silent while the API is fresh", () => {
    expect(healthLine(health({ ok: true }), null)).toBeNull();
  });

  test("an unreachable API wins over a cached answer", () => {
    expect(healthLine(health({ ok: true }), new Error("fetch failed"))?.tone).toBe("error");
  });

  test("stale passes say when the older one last synced, on the API's clock", () => {
    const h = health({ reconcile: pass(700, false), history: pass(880, false) });
    expect(healthLine(h, null)?.text).toBe("Data delayed · last synced 5 min ago");
  });

  test("a failing pass does not claim a last sync", () => {
    const h = health({ history: pass(995, false, "rpc 429") });
    expect(healthLine(h, null)?.text).toBe("Data delayed · the indexer can't read the chain right now");
  });

  test("a halt is an error", () => {
    const h = health({ halts: [{ address: "A", signature: "S", error: "decode" }] });
    expect(healthLine(h, null)?.tone).toBe("error");
  });
});
