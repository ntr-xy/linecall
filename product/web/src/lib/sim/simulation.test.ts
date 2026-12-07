import { describe, expect, test } from "bun:test";
import { verifySignedReading } from "@parallax/core";
import { stageOf, marketOn } from "../game/stage";
import { exitOf, planExit } from "@parallax/chain/directions";
import { cashOutOf, ticketOf } from "../game/ticket";
import { Simulation, SIM_PLAYER } from "./simulation";
import { TicketChanged, type Held } from "../play/account";

// A fixed clock inside the live operating hours, so the simulation is deterministic.
const W = Date.parse("2026-12-07T10:00:00Z") / 1000;
/** The deck's cash-out plan for a holding, its rest's sale quoted to receive `received`. */
const planFor = (h: Held, received = 0n) => {
  const exit = exitOf(h.yes, h.no);
  return planExit(exit, exit.rest === null ? null : { received });
};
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

  test("the player cashes out before the minute: the quote's mUSDC back, the ticket sold, the profit what it made", async () => {
    const { sim, set } = simAt(W - 300);
    const me = sim.account();
    await me.fund();
    const market = (await sim.markets()).find((m) => m.opened?.windowStart === W)!;
    await me.buy(market, "yes", 10_000_000n, 0n);
    set(W - 200);
    const position = () => sim.wallet(SIM_PLAYER).then((w) => w.markets[0]!);
    const held = cashOutOf(ticketOf(await position(), await sim.market(market.address)))!;
    expect(held.no).toBe(0n);
    const q = await sim.quote(market.address, "yesToUsdc", held.yes);
    await expect(me.cashOut(market, planFor(held, BigInt(q.received)), BigInt(q.received) + 1n)).rejects.toThrow(
      "price moved",
    );
    // Quoted for another amount than the wallet holds (a trade the index had not seen): nothing is sold.
    await expect(me.cashOut(market, planFor({ ...held, yes: held.yes - 1n }), 0n)).rejects.toBeInstanceOf(
      TicketChanged,
    );
    await expect(me.cashOut(market, planFor({ ...held, yes: held.yes + 1n }), 0n)).rejects.toBeInstanceOf(
      TicketChanged,
    );
    await me.cashOut(market, planFor(held, BigInt(q.received)), BigInt(q.received));
    expect((await me.balances()).usdc).toBe(240_000_000n + BigInt(q.received));
    const p = await position();
    expect([p.yes, p.no, p.bought.yes, p.collateral, p.profit]).toEqual([
      "0",
      "0",
      String(held.yes),
      String(BigInt(q.received) - 10_000_000n),
      String(BigInt(q.received) - 10_000_000n),
    ]);
    expect(ticketOf(p, await sim.market(market.address)).state).toEqual({ kind: "cashedOut", played: "yes" });
    // The sale is in the market's trades, as the API lists one.
    expect((await sim.trades(market.address, 1))[0]).toMatchObject({
      trader: SIM_PLAYER,
      direction: "yesToUsdc",
      collateral: q.received,
      yes: String(-held.yes),
    });
    // Trading closes at the window's start.
    await me.buy(market, "no", 5_000_000n, 0n);
    set(W);
    const no = BigInt((await position()).no);
    await expect(me.cashOut(market, planFor({ yes: 0n, no }), 0n)).rejects.toThrow("marketExpired");
  });

  test("a ticket holding both sides cashes out whole: the pairs redeemed, the rest sold, for what it is worth", async () => {
    const { sim, set } = simAt(W - 300);
    const me = sim.account();
    await me.fund();
    const market = (await sim.markets()).find((m) => m.opened?.windowStart === W)!;
    await me.buy(market, "yes", 10_000_000n, 0n);
    await me.buy(market, "no", 4_000_000n, 0n);
    set(W - 200);
    const position = () => sim.wallet(SIM_PLAYER).then((w) => w.markets[0]!);
    const before = await position();
    const ticket = ticketOf(before, await sim.market(market.address));
    expect([ticket.side, ticket.state.kind, ticket.other > 0n]).toEqual(["yes", "waiting", true]);
    const held = cashOutOf(ticket)!;
    // The deck's quote: the exit's split, its sale quoted as the API quotes a swap, the pairs one mUSDC each.
    const exit = exitOf(held.yes, held.no);
    expect(exit.pairs).toBe(held.no);
    expect(exit.rest).toEqual({ side: "yes", direction: "yesToUsdc", amount: held.yes - held.no });
    const q = await sim.quote(market.address, exit.rest!.direction, exit.rest!.amount);
    const total = planExit(exit, { received: BigInt(q.received) }).returns;
    // What the ticket is worth (the valuation the API serves) is what cashing out returns.
    expect(BigInt(before.profit)).toBe(total - 14_000_000n);
    // Either side changed since the quote: nothing is sent.
    await expect(me.cashOut(market, planFor({ ...held, no: held.no + 1n }), 0n)).rejects.toBeInstanceOf(TicketChanged);
    await expect(me.cashOut(market, planFor({ yes: held.yes, no: 0n }), 0n)).rejects.toBeInstanceOf(TicketChanged);
    await expect(me.cashOut(market, planFor(held, BigInt(q.received)), BigInt(q.received) + 1n)).rejects.toThrow(
      "price moved",
    );
    const trades = (await sim.market(market.address)).trades;
    await me.cashOut(market, planFor(held, BigInt(q.received)), BigInt(q.received));
    expect((await me.balances()).usdc).toBe(236_000_000n + total);
    const p = await position();
    expect([p.yes, p.no, p.sold, p.collateral, p.profit]).toEqual([
      "0",
      "0",
      p.bought,
      String(total - 14_000_000n),
      String(total - 14_000_000n),
    ]);
    expect(ticketOf(p, await sim.market(market.address)).state).toEqual({ kind: "cashedOut", played: "yes" });
    // The redemption is not a trade (the API's trades and volume count swaps): the sale is.
    expect((await sim.market(market.address)).trades).toBe(trades + 1);
    expect((await sim.trades(market.address, 1))[0]).toMatchObject({
      direction: "yesToUsdc",
      yes: String(-(held.yes - held.no)),
    });
    // Once the market pays, the ticket is still the one cashed out.
    set(W + 3600);
    const paid = await sim.market(market.address);
    expect(paid.status).not.toBe("unresolved");
    expect(ticketOf(await position(), paid).state).toEqual({ kind: "cashedOut", played: "yes" });
  });
});
