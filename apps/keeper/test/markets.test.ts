// The keeper's market duties against the adapter's SBF build and the pinned pm-AMM and Metaplex binaries in LiteSVM:
// opening and seeding on rewarded feeds, the pause list, liquidity out before resolution, resolution (final, rolled,
// never opened, expired), redemption, fee sweeping, and rounds a market follows. The lifecycle runs with one keeper
// process and with a fresh process before every tick.

import {
  allMarkets,
  COLLATERAL_MINT,
  fetchOracleAccount,
  hourMean,
  oraclePda,
  outcome,
  outcomeTokenAccounts,
  pmAmmPda,
  pmammPda,
  retainedUntil,
  tokenBalance,
  type Market,
} from "@parallax/chain";
import { T0 } from "@parallax/chain/testing";
import {
  createAssociatedTokenAccountIdempotentInstruction,
  createMintToInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import type { PublicKey } from "@solana/web3.js";
import { describe, expect, test } from "bun:test";
import { harness, liveWindows, round, verify, type Harness } from "./helpers";

const USDC = 1_000_000n;
const HISTORY = [35n, 57n, 41n, 47n, 52n, 38n, 44n, 49n, 40n, 46n, 43n, 50n]; // mean 45.17: K = 45
const HOUR = 3600;
const MARKET_CONFIG = {
  markets: { windowEverySecs: HOUR, minLeadSecs: 900, seedUsdc: "50", reserveSol: 1 },
  alerts: { lowSol: 1, lowUsdc: "10" },
};

async function marketHarness(): Promise<Harness> {
  const h = await harness({ markets: true, config: MARKET_CONFIG });
  await h.env.setFeedRewarded(h.feed);
  await h.env.recordHistory(h.feed, HISTORY);
  await h.env.fund(h.payer.publicKey, 1000n * USDC);
  return h;
}

const markets = async (h: Harness) =>
  (await allMarkets(h.env.chain)).sort((a, b) => Number(a.market.windowStart - b.market.windowStart));
const marketOn = async (h: Harness, windowStart: number): Promise<{ address: PublicKey; market: Market }> => {
  const found = (await markets(h)).find((m) => m.market.windowStart === BigInt(windowStart));
  if (!found) throw new Error(`no market follows ${windowStart}`);
  return found;
};
const usdcOf = async (h: Harness) =>
  (await tokenBalance(h.env.chain, getAssociatedTokenAddressSync(COLLATERAL_MINT, h.payer.publicKey)))!;

for (const mode of ["one process", "restarted before every tick"] as const) {
  describe(`market lifecycle (${mode})`, async () => {
    const h = await marketHarness();
    const { env } = h;
    const process = h.keeper();
    const tick = () => (mode === "one process" ? process : h.keeper()).tick();
    const verifiers = [await env.addVerifier(), await env.addVerifier()];
    const wA = T0 + HOUR; // first window of 10:00
    const wB = T0 + 2 * HOUR; // first window of 11:00

    test("opens a seeded market on the first window of each period, at K = floor(hour mean)", async () => {
      await tick(); // rounds first: a market opens on a round the snapshot shows
      expect(await markets(h)).toEqual([]);
      await tick();
      const ms = await markets(h);
      expect(ms.map((m) => [Number(m.market.windowStart), m.market.threshold, m.market.status])).toEqual([
        [wA, 45n, "unresolved"],
        [wB, 45n, "unresolved"],
      ]);
      const feed = (await fetchOracleAccount(env.chain, "feed", h.feed))!;
      expect(hourMean(feed.histogram[10]!)).toBe(45n);
      expect(await usdcOf(h)).toBe(900n * USDC);
      expect((await tick()).actions).toEqual([]);
    });

    test("once trading ends, takes its liquidity out before resolving", async () => {
      env.chain.setTime(wA);
      const { actions } = await tick();
      expect(actions.map((a) => a.kind)).toContain("withdraw");
      const { market } = await marketOn(h, wA);
      expect((await env.chain.accounts([pmAmmPda.lpPosition(market.pmAmmMarket, h.payer.publicKey)]))[0]).toBeNull();
    });

    test("resolves from the final value, then redeems the winning side", async () => {
      await verify(h, verifiers, wA, [57n, 57n]);
      const r = (await round(h, wA))!;
      env.chain.setTime(Number(r.revealEnd));
      await tick(); // finalize
      await tick(); // resolve
      const { market } = await marketOn(h, wA);
      expect(market.status).toBe("yes");
      await tick(); // redeem
      const t = outcomeTokenAccounts(market.pmAmmMarket, h.payer.publicKey);
      expect(await env.chain.accounts([t.userYes, t.userNo])).toEqual([null, null]);
      // No trades: the 50 mUSDC seed came back, but for pm-AMM's fixed-point truncation (at most a base unit).
      expect(900n * USDC - (await usdcOf(h))).toBeLessThanOrEqual(1n);
    });

    test("a failed window rolls the market to the next one", async () => {
      env.chain.setTime(wB); // nobody verifies wB
      await tick(); // withdraw
      const r = (await round(h, wB))!;
      env.chain.setTime(Number(r.revealEnd));
      await tick(); // finalize: NoQuorum
      expect(outcome((await round(h, wB))!)).toEqual({ kind: "failed", reason: "noQuorum" });
      await tick(); // resolve: roll
      const rolled = (await markets(h)).find((m) => m.market.attempts === 2)!;
      expect(rolled.market.windowStart).toBe(BigInt(wB + 600));
      expect(rolled.market.status).toBe("unresolved");
    });

    test("sweeps creator fees into the reward vault", async () => {
      const authority = pmammPda.authority();
      const feeAccount = getAssociatedTokenAddressSync(COLLATERAL_MINT, authority, true);
      await env.chain.send(
        [
          createAssociatedTokenAccountIdempotentInstruction(
            env.admin.publicKey,
            feeAccount,
            authority,
            COLLATERAL_MINT,
          ),
          createMintToInstruction(COLLATERAL_MINT, feeAccount, env.admin.publicKey, 1_234_567n),
        ],
        [env.admin],
      );
      const vault = oraclePda.rewardVault(COLLATERAL_MINT);
      const before = (await tokenBalance(env.chain, vault))!;
      await tick();
      expect((await tokenBalance(env.chain, vault))! - before).toBe(1_234_567n);
      expect(await tokenBalance(env.chain, feeAccount)).toBe(0n);
    });

    test("the pause list stops new markets and nothing else", async () => {
      h.paused.add("tokyo-yasukuni");
      const before = (await markets(h)).length;
      const now = wB + 3 * HOUR + 60;
      env.chain.setTime(now);
      await tick();
      await tick();
      expect((await markets(h)).length).toBe(before);
      // Rounds still open on the cadence.
      expect((await liveWindows(h)).at(-1)).toBe(Math.floor(now / 600) * 600 + 7200);
      h.paused.delete("tokyo-yasukuni");
      await tick();
      expect((await markets(h)).length).toBeGreaterThan(before);
    });
  });
}

describe("the window a market follows, across the oracle's horizons", async () => {
  // Rounds open only one hour ahead, and once the market is open the keeper serves no feed: the windows the market
  // rolls onto have no round unless the keeper opens them because the market follows them.
  const h = await harness({ markets: true, config: { ...MARKET_CONFIG, roundLeadSecs: HOUR } });
  await h.env.setFeedRewarded(h.feed);
  await h.env.recordHistory(h.feed, HISTORY);
  await h.env.fund(h.payer.publicKey, 1000n * USDC);
  const { env } = h;
  const keeper = h.keeper();
  const wA = T0 + HOUR;
  const OPEN_HORIZON = 6 * HOUR;
  const RETENTION = 12 * HOUR;
  const market = async () => (await markets(h))[0]!.market;
  const resolveOf = (actions: { kind: string }[]) => actions.filter((a) => a.kind === "resolve");

  test("a market opens on the last window within the lead and rolls onto a window without a round", async () => {
    await keeper.tick();
    await keeper.tick();
    expect((await market()).windowStart).toBe(BigInt(wA));
    expect((await liveWindows(h)).at(-1)).toBe(wA);
    h.config.feeds.length = 0;
    env.chain.setTime(Number((await round(h, wA))!.revealEnd));
    await keeper.tick(); // withdraw, finalize (NoQuorum)
    await keeper.tick(); // resolve: roll
    expect(await market()).toMatchObject({ windowStart: BigInt(wA + 600), attempts: 2 });
    expect(await round(h, wA + 600)).toBeNull();
  });

  test("within the open horizon the keeper opens it late (NotOpened) and the market rolls on", async () => {
    const w = wA + 600;
    env.chain.setTime(w + OPEN_HORIZON - 1);
    const { actions } = await keeper.tick();
    expect(actions.filter((a) => a.kind === "openRound")).toMatchObject([{ why: "followed", windowStart: BigInt(w) }]);
    expect(outcome((await round(h, w))!)).toEqual({ kind: "failed", reason: "notOpened" });
    await keeper.tick();
    expect(await market()).toMatchObject({ windowStart: BigInt(w + 600), attempts: 3 });
  });

  test("past the open horizon a missing round proves the window never had one: resolve rolls without opening", async () => {
    const w = wA + 1200;
    env.chain.setTime(w + OPEN_HORIZON);
    const { actions } = await keeper.tick();
    expect(actions.filter((a) => a.kind === "openRound")).toEqual([]);
    expect(resolveOf(actions).length).toBe(1);
    expect(await market()).toMatchObject({ windowStart: BigInt(w + 600), attempts: 4 });
  });

  test("past retention the window cannot be read: alerted, and nothing is sent (the adapter agrees)", async () => {
    const w = wA + 1800;
    env.chain.setTime(w + RETENTION);
    const { actions, alerts } = await keeper.tick();
    expect(resolveOf(actions)).toEqual([]);
    expect(alerts.map((a) => a.kind)).toContain("expiredMarket");
    // One second earlier it was still provably never opened.
    env.chain.setTime(w + RETENTION - 1);
    const earlier = await keeper.tick();
    expect(resolveOf(earlier.actions).length).toBe(1);
  });
});

describe("a round a market follows is never closed under it", async () => {
  const h = await marketHarness();
  const { env } = h;
  const keeper = h.keeper();
  const wA = T0 + HOUR;

  test("past retention, the market is resolved first and its round closed on a later tick", async () => {
    await keeper.tick();
    await keeper.tick();
    await marketOn(h, wA);
    // The round settles (NoQuorum) while the keeper is away; it returns after the round's retention.
    const r = (await round(h, wA))!;
    env.chain.setTime(Number(r.revealEnd));
    const { oracleIx } = await import("@parallax/chain");
    await env.chain.send(
      [
        await oracleIx.finalize({
          mint: env.mint,
          feed: h.feed,
          round: oraclePda.round(h.feed, wA),
          revealedCommits: [],
        }),
      ],
      [env.admin],
    );
    env.chain.setTime(Number(retainedUntil((await round(h, wA))!)) + 60);
    const first = await keeper.tick();
    expect(first.actions.filter((a) => a.kind === "resolve").length).toBe(1);
    expect(first.actions.filter((a) => a.kind === "closeRound" && a.windowStart === BigInt(wA))).toEqual([]);
    const second = await keeper.tick();
    expect(second.actions.filter((a) => a.kind === "closeRound" && a.windowStart === BigInt(wA)).length).toBe(1);
    expect(await round(h, wA)).toBeNull();
  });
});
