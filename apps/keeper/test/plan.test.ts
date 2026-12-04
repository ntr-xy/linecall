// The planner on snapshots read from LiteSVM and then altered the way a lagging RPC node or an empty wallet would
// alter them, plus the keeper's refusal and pause-list handling.

import { T0 } from "@parallax/chain/testing";
import { describe, expect, test } from "bun:test";
import { firstOfPeriod, plan, type Policy } from "../src/plan";
import { readSnapshot } from "../src/snapshot";
import { FEED, harness, round, verify } from "./helpers";

const USDC = 1_000_000n;
const HISTORY = [35n, 57n, 41n, 47n, 52n, 38n, 44n, 49n, 40n, 46n, 43n, 50n];

describe("firstOfPeriod", () => {
  test("marks the first window of each UTC-aligned period, whatever the feed's offset", () => {
    const hour = 3600n;
    expect(firstOfPeriod(0n, 600n, hour)).toBe(true);
    expect(firstOfPeriod(600n, 600n, hour)).toBe(false);
    expect(firstOfPeriod(3000n, 600n, hour)).toBe(false);
    expect(firstOfPeriod(3600n, 600n, hour)).toBe(true);
    // Offset 420: windows at …, 3420, 4020, …: 4020 is the first in [3600, 7200).
    expect(firstOfPeriod(3420n, 600n, hour)).toBe(false);
    expect(firstOfPeriod(4020n, 600n, hour)).toBe(true);
    expect(firstOfPeriod(-3600n, 600n, hour)).toBe(true);
    expect(firstOfPeriod(-3000n, 600n, hour)).toBe(false);
  });
});

describe("planning on an altered snapshot", async () => {
  const h = await harness({
    markets: true,
    config: { markets: { windowEverySecs: 3600, minLeadSecs: 900, seedUsdc: "50", reserveSol: 1 } },
  });
  const { env } = h;
  await env.setFeedRewarded(h.feed);
  await env.recordHistory(h.feed, HISTORY);
  await env.fund(h.payer.publicKey, 100n * USDC);
  const keeper = h.keeper();
  await keeper.tick();
  const policy: Policy = { config: h.config, keeper: h.payer.publicKey, paused: new Set(), refused: () => false };
  const snapshot = () => readSnapshot(env.chain, h.config.feeds, h.payer.publicKey);

  test("a market is planned when the wallet can pay for it", async () => {
    const kinds = plan(await snapshot(), policy).actions.map((a) => a.kind);
    expect(kinds.filter((k) => k === "openMarket").length).toBe(2);
  });

  test("no market below the SOL reserve or without the seed", async () => {
    const s = await snapshot();
    const poor = { ...s, wallet: { ...s.wallet, lamports: h.config.markets.reserveSol - 1n } };
    expect(plan(poor, policy).actions.filter((a) => a.kind === "openMarket")).toEqual([]);
    const dry = { ...s, wallet: { ...s.wallet, usdc: h.config.markets.seedUsdc - 1n } };
    expect(plan(dry, policy).actions.filter((a) => a.kind === "openMarket")).toEqual([]);
  });

  test("no market on a paused feed, an unrewarded one, or a round the programs refused", async () => {
    const s = await snapshot();
    const none = (p: Policy, snap = s) => plan(snap, p).actions.filter((a) => a.kind === "openMarket");
    expect(none({ ...policy, paused: new Set([FEED]) })).toEqual([]);
    expect(none({ ...policy, refused: () => true })).toEqual([]);
    const unrewarded = { ...s, served: s.served.map((f) => ({ ...f, feed: { ...f.feed!, rewarded: false } })) };
    expect(none(policy, unrewarded)).toEqual([]);
  });

  test("finalize waits until the snapshot shows every reveal", async () => {
    const [a, b] = [await env.addVerifier(), await env.addVerifier()];
    const w = T0 + 600;
    await verify(h, [a, b], w, [57n, 57n]);
    env.chain.setTime(Number((await round(h, w))!.revealEnd));
    const s = await snapshot();
    expect(plan(s, policy).actions.filter((x) => x.kind === "finalize").length).toBe(1);
    const lagging = { ...s, commits: s.commits.slice(1) };
    expect(plan(lagging, policy).actions.filter((x) => x.kind === "finalize")).toEqual([]);
  });
});

describe("refusals and the pause list", async () => {
  // One sample in every hour, fewer than the oracle's eligibility needs (IneligibleHourHistory): open_market is refused.
  const h = await harness({
    markets: true,
    config: { markets: { windowEverySecs: 3600, minLeadSecs: 900, seedUsdc: "50", reserveSol: 1 } },
  });
  const { env } = h;
  await env.setFeedRewarded(h.feed);
  await env.recordHistory(h.feed, [45n]);
  await env.fund(h.payer.publicKey, 100n * USDC);
  const keeper = h.keeper();
  await keeper.tick();

  test("a refused market open is not retried while the feed is unchanged", async () => {
    const first = await keeper.tick();
    expect(first.actions.filter((a) => a.kind === "openMarket").length).toBe(2);
    expect(first.failed).toBe(2);
    expect(h.logs.some((l) => l.startsWith("WARN open market") && l.includes("ineligibleHourHistory"))).toBe(true);
    const second = await keeper.tick();
    expect(second.actions.filter((a) => a.kind === "openMarket")).toEqual([]);
  });

  test("it is retried once the feed's state changes", async () => {
    await env.recordHistory(h.feed, HISTORY);
    const third = await keeper.tick();
    expect(third.actions.filter((a) => a.kind === "openMarket").length).toBe(2);
    expect(third.failed).toBe(0);
  });

  test("an unreadable pause list pauses every feed and raises an alert", async () => {
    const broken = new (await import("../src/keeper")).Keeper({
      chain: env.chain,
      payer: h.payer,
      config: h.config,
      paused: () => {
        throw new Error("pause.json: Unexpected token");
      },
      status: new (await import("../src/status")).StatusBook(h.config.statusPath, h.payer.publicKey),
      log: { info: () => {}, warn: () => {}, error: () => {} },
    });
    env.chain.setTime(T0 + 3 * 3600);
    const { actions, alerts } = await broken.tick();
    expect(actions.filter((a) => a.kind === "openMarket")).toEqual([]);
    expect(alerts.map((a) => a.kind)).toContain("pauseList");
  });
});
