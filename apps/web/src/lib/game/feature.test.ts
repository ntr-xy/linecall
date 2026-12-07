import { describe, expect, test } from "bun:test";
import { Simulation, SIM_PLAYER } from "../sim/simulation";
import { cabView } from "./cab";
import type { Call } from "./calls";
import { featured, LINGER_SECS } from "./feature";

const W = Date.parse("2026-12-07T10:00:00Z") / 1000;

/** A simulation the test can move through time, with the player's account. */
function world(start: number) {
  let now = start;
  const sim = new Simulation({ now: () => now });
  const player = sim.account();
  const at = async (t: number, preferBet = false, calls: Record<string, { call?: Call }> = {}) => {
    now = t;
    const [feed, rounds, markets, wallet] = await Promise.all([
      sim.feed("tokyo-yasukuni"),
      sim.rounds("tokyo-yasukuni"),
      sim.markets(),
      sim.wallet(SIM_PLAYER),
    ]);
    return featured({
      view: cabView({ feed, rounds, markets, windowSecs: 60, now }),
      positions: wallet.markets,
      calls,
      now,
      preferBet,
    });
  };
  return { sim, player, at };
}

describe("featured round", () => {
  test("with no ticket, the stage is the next market to bet on", async () => {
    const { at } = world(W - 300);
    const f = await at(W - 300);
    expect(f.mode).toBe("bet");
    if (f.mode === "bet") expect(f.row.round.windowStart).toBe(W);
  });

  test("a bought round stays on stage through the minute and the verifiers, not the round after it", async () => {
    const { sim, player, at } = world(W - 300);
    await player.fund();
    const market = (await sim.markets()).find((m) => m.opened?.windowStart === W)!;
    await player.buy(market, "yes", 10_000_000n, 0n);

    const before = await at(W - 200);
    expect(before.mode).toBe("bet"); // the window has not started: still the bet, now showing the ticket
    if (before.mode === "bet") expect(before.position).not.toBeNull();

    for (const t of [W + 20, W + 300, W + 600]) {
      const f = await at(t);
      expect(f.mode).toBe("journey");
      if (f.mode === "journey") expect(f.row.round.windowStart).toBe(W);
    }
  });

  test("the player can step to the next bet while their round is verified", async () => {
    const { sim, player, at } = world(W - 300);
    await player.fund();
    await player.buy(
      (await sim.markets()).find((m) => m.opened?.windowStart === W)!,
      "no",
      5_000_000n,
      0n,
    );
    const f = await at(W + 300, true);
    expect(f.mode).toBe("bet");
    if (f.mode === "bet") expect(f.row.round.windowStart).toBe(W + 900);
  });

  test("a called round is on stage from its minute until moments after it settles; the next bet is a step away", async () => {
    const { sim, at } = world(W - 300);
    const round = (await sim.rounds("tokyo-yasukuni")).find((r) => r.windowStart === W)!;
    const calls = { [round.address]: { call: { side: "over" as const, line: 12, windowStart: W } } };
    expect((await at(W - 200, false, calls)).mode).toBe("bet"); // not started yet
    for (const t of [W + 20, W + 300]) {
      const f = await at(t, false, calls);
      expect(f.mode).toBe("called");
      if (f.mode === "called") expect([f.row.round.windowStart, f.call.line]).toEqual([W, 12]);
    }
    expect((await at(W + 300, true, calls)).mode).toBe("bet");
    const settled = (await sim.rounds("tokyo-yasukuni")).find((r) => r.windowStart === W)!;
    const revealEnd = settled.revealEnd;
    expect((await at(revealEnd + LINGER_SECS - 1, false, calls)).mode).toBe("called");
    expect((await at(revealEnd + LINGER_SECS + 1, false, calls)).mode).not.toBe("called");
  });

  test("a bet journey takes the stage before a called round", async () => {
    const { sim, player, at } = world(W - 300);
    await player.fund();
    await player.buy(
      (await sim.markets()).find((m) => m.opened?.windowStart === W)!,
      "yes",
      10_000_000n,
      0n,
    );
    const round = (await sim.rounds("tokyo-yasukuni")).find((r) => r.windowStart === W)!;
    const calls = { [round.address]: { call: { side: "under" as const, line: 9, windowStart: W } } };
    expect((await at(W + 20, false, calls)).mode).toBe("journey");
    expect((await at(W + 20, false, calls)).mode).toBe("journey");
  });

  test("after the payout: winnings stay until collected, a miss lingers briefly then leaves", async () => {
    const { sim, player, at } = world(W - 300);
    await player.fund();
    const market = (await sim.markets()).find((m) => m.opened?.windowStart === W)!;
    await player.buy(market, "yes", 10_000_000n, 0n);
    await player.buy(market, "no", 10_000_000n, 0n);
    const paid = W + 90 + 480 + 120 + 12 + 10;
    // Holding both sides, one of them won: on stage until collected.
    expect((await at(paid + LINGER_SECS + 60)).mode).toBe("journey");
    await player.collect(await sim.market(market.address));
    const after = await at(paid + 30);
    expect(after.mode).toBe("journey"); // collected moments ago: still lingering
    expect((await at(paid + LINGER_SECS + 1)).mode).not.toBe("journey");
  });
});
