import { describe, expect, test } from "bun:test";
import { Simulation } from "../sim/simulation";
import { cabView } from "./cab";

const W = Date.parse("2026-12-07T10:00:00Z") / 1000;

async function viewAt(now: number) {
  const sim = new Simulation({ now: () => now });
  const [feed, rounds, markets] = await Promise.all([
    sim.feed("tokyo-yasukuni"),
    sim.rounds("tokyo-yasukuni"),
    sim.markets(),
  ]);
  return cabView({ feed, rounds, markets, windowSecs: 60, now });
}

describe("cab view", () => {
  test("trades the next window's market and focuses the minute that started last", async () => {
    const v = await viewAt(W - 300);
    expect(v.trade?.round.windowStart).toBe(W);
    expect(v.focus?.round.windowStart).toBe(W - 900);
    expect(v.board[0]!.round.windowStart).toBeGreaterThanOrEqual(W);
    expect(v.open).toBe(true);
  });
  test("during the minute the focus is live and the next market is not open yet", async () => {
    const v = await viewAt(W + 20);
    expect(v.focus?.stage.kind).toBe("live");
    expect(v.trade).toBeNull(); // the 10:15 market opens at 10:02
    expect(v.nextWindow).toBe(W + 900);
  });
  test("outside operating hours nothing trades and the next window is the next morning (UTC)", async () => {
    const night = Date.parse("2026-12-07T23:00:00Z") / 1000;
    const v = await viewAt(night);
    expect(v.open).toBe(false);
    expect(v.trade).toBeNull();
    expect(v.nextWindow).toBe(Date.parse("2026-12-08T08:00:00Z") / 1000);
  });
});
