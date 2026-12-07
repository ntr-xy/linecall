import { describe, expect, test } from "bun:test";
import { verifySignedReading } from "@parallax/core";
import { stageOf, marketOn } from "../game/stage";
import { Simulation, SIM_PLAYER } from "./simulation";

// A fixed clock inside the live operating hours, so the simulation is deterministic.
const W = Date.parse("2026-12-07T10:00:00Z") / 1000;
const simAt = (t: number) => {
  let now = t;
  const sim = new Simulation({ now: () => now });
  return { sim, set: (v: number) => (now = v) };
};

describe("simulation", () => {
  test("a round walks the oracle's phases on the live phase clock", async () => {
    const { sim, set } = simAt(W - 60);
    const address = (await sim.rounds("tokyo-yasukuni")).find((r) => r.windowStart === W)!.address;
    const phaseAt = async (t: number) => (set(t), (await sim.round(address)).phase);
    expect(await phaseAt(W - 1)).toBe("open");
    expect(await phaseAt(W + 30)).toBe("observing");
    expect(await phaseAt(W + 90)).toBe("commit");
    expect(await phaseAt(W + 90 + 480)).toBe("reveal");
    expect(await phaseAt(W + 90 + 480 + 120)).toBe("settling");
    expect(["final", "failed"]).toContain(await phaseAt(W + 90 + 480 + 120 + 60));
  });

  test("revealed readings carry real signatures and one crossing per counted vehicle", async () => {
    const { sim, set } = simAt(W + 2000);
    const rounds = await sim.rounds("tokyo-yasukuni");
    const final = rounds.find((r) => r.phase === "final")!;
    set(W + 4000);
    const readings = await sim.readings(final.address);
    expect(readings.length).toBe(3);
    for (const r of readings) {
      const env = verifySignedReading(r.envelope);
      expect(env.reading.status).toBe("ok");
      if (env.reading.status === "ok") expect(env.reading.metric.events.length).toBe(env.reading.value);
    }
  });

  test("a quote is pm-AMM's swap: the fee is 2% and the price rises on a YES buy", async () => {
    const { sim } = simAt(W - 300);
    const market = (await sim.markets()).find((m) => m.opened?.windowStart === W)!;
    const q = await sim.quote(market.address, "usdcToYes", 10_000_000n);
    expect(BigInt(q.fee)).toBe(200_000n);
    expect(q.priceAfterBps).toBeGreaterThan(q.priceBeforeBps);
    expect(BigInt(q.received)).toBeGreaterThan(10_000_000n); // a YES share costs under 1 mUSDC near an even price
  });

  test("the player funds, buys, and the market and round agree on the stage", async () => {
    const { sim, set } = simAt(W - 300);
    const me = sim.account();
    expect(me.address).toBe(SIM_PLAYER);
    await me.fund();
    const market = (await sim.markets()).find((m) => m.opened?.windowStart === W)!;
    await me.buy(market, "yes", 10_000_000n, 0n);
    expect((await me.balances()).usdc).toBe(240_000_000n);
    const round = (await sim.rounds("tokyo-yasukuni")).find((r) => r.windowStart === W)!;
    const s = stageOf({
      round,
      market: marketOn(await sim.markets(), market.feed, W),
      windowSecs: 60,
      quorum: 2,
      now: W - 300,
    });
    expect(s.kind).toBe("trading");
    set(W + 20);
    const live = await sim.rounds("tokyo-yasukuni");
    const r2 = live.find((r) => r.windowStart === W)!;
    expect(stageOf({ round: r2, market: undefined, windowSecs: 60, quorum: 2, now: W + 20 }).kind).toBe("live");
    expect((await sim.wallet(SIM_PLAYER)).markets.length).toBe(1);
  });
});
