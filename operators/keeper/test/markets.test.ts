// The keeper's market duties against the adapter's SBF build and the pinned pm-AMM and Metaplex binaries in LiteSVM:
// opening and seeding on rewarded feeds at the window's own hour mean, the pause list, liquidity out before
// resolution and pairs redeemed, resolution (final, rolled, never opened, expired), redemption, the residual path when
// someone else resolved first, squatted market ids, fee sweeping, and rounds a market follows. The lifecycle runs with
// one keeper process and with a fresh process before every tick.

import {
  allDecoded,
  allMarkets,
  COLLATERAL_MINT,
  decodeLpPosition,
  fieldOffset,
  OPEN_MARKET_COMPUTE_UNITS,
  ORACLE_PROGRAM_ID,
  oracleDiscriminator,
  PM_AMM_PROGRAM_ID,
  fetchOracleAccount,
  hourMean,
  oracleIx,
  oraclePda,
  outcome,
  outcomeTokenAccounts,
  PMAMM_PROGRAM_ID,
  pmAmmIx,
  pmAmmPda,
  pmAmmProgram,
  pmammIx,
  pmammPda,
  retainedUntil,
  TOKEN_METADATA_PROGRAM_ID,
  tokenBalance,
  type Market,
  pmAmmComputeLimit,
  PM_AMM_COMPUTE_UNITS,
} from "@parallax/chain";
import { T0, overrideChain } from "@parallax/chain/testing";
import { BN } from "@anchor-lang/core";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  createMintToInstruction,
  createTransferInstruction,
  getAssociatedTokenAddressSync,
  TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import {
  ComputeBudgetInstruction,
  ComputeBudgetProgram,
  Keypair,
  SystemProgram,
  SYSVAR_RENT_PUBKEY,
  type PublicKey,
  type TransactionInstruction,
} from "@solana/web3.js";
import { address, lamports } from "@solana/kit";
import type { TransactionMetadata } from "litesvm";
import { describe, expect, test } from "bun:test";
import { marketIds } from "../src/keeper";
import { harness, liveWindows, round, verify, type Harness } from "./helpers";

const USDC = 1_000_000n;
const HISTORY = [35n, 57n, 41n, 47n, 52n, 38n, 44n, 49n, 40n, 46n, 43n, 50n]; // mean 45.17
/** A different history in every hour: hour h has mean 45.17 + h, so K = 45 + h. */
const hourly = (h: number) => HISTORY.map((v) => v + BigInt(h));
const HOUR = 3600;
const MARKET_CONFIG = {
  reserveSol: 1,
  markets: { windowEverySecs: HOUR, minLeadSecs: 900, seedUsdc: "50" },
  alerts: { lowSol: 2, lowUsdc: "10" }, // above the reserve, as the configuration requires
};

async function marketHarness(config: Record<string, unknown> = {}): Promise<Harness> {
  const h = await harness({ markets: true, config: { ...MARKET_CONFIG, ...config } });
  await h.env.setFeedRewarded(h.feed);
  await h.env.recordHistory(h.feed, hourly);
  await h.env.fund(h.payer.publicKey, 1000n * USDC);
  return h;
}

const markets = async (h: Harness): Promise<{ address: PublicKey; market: Market }[]> =>
  allDecoded(await allMarkets(h.env.chain))
    .map(({ address, account }) => ({ address, market: account }))
    .sort((a, b) => Number(a.market.windowStart - b.market.windowStart));
const marketOn = async (h: Harness, windowStart: number): Promise<{ address: PublicKey; market: Market }> => {
  const found = (await markets(h)).find((m) => m.market.windowStart === BigInt(windowStart));
  if (!found) throw new Error(`no market follows ${windowStart}`);
  return found;
};
const usdcOf = async (h: Harness) =>
  (await tokenBalance(h.env.chain, getAssociatedTokenAddressSync(COLLATERAL_MINT, h.payer.publicKey)))!;
const kinds = (r: { actions: { kind: string }[] }) => r.actions.map((a) => a.kind);

for (const mode of ["one process", "restarted before every tick"] as const) {
  describe(`market lifecycle (${mode})`, async () => {
    const h = await marketHarness();
    const { env } = h;
    const process = h.keeper();
    const tick = async () => {
      const result = await (mode === "one process" ? process : h.keeper()).tick();
      expect(result.failed).toBe(0);
      return result;
    };
    const verifiers = [await env.addVerifier(), await env.addVerifier()];
    const wA = T0 + HOUR; // 10:00 (09:00's period has started: no market on it)
    const wB = T0 + 2 * HOUR; // 11:00

    test("opens one seeded market per period, at K = floor(mean) of the window's own hour", async () => {
      await tick(); // rounds first: a market opens on a round the snapshot shows
      expect(await markets(h)).toEqual([]);
      await tick();
      const ms = await markets(h);
      expect(ms.map((m) => [Number(m.market.windowStart), m.market.threshold, m.market.status])).toEqual([
        [wA, 55n, "unresolved"],
        [wB, 56n, "unresolved"],
      ]);
      const feed = (await fetchOracleAccount(env.chain, "feed", h.feed))!;
      expect([10, 11].map((hr) => hourMean(feed.histogram[hr]!))).toEqual([55n, 56n]);
      expect(await usdcOf(h)).toBe(900n * USDC);
      expect((await tick()).actions).toEqual([]);
      // No more markets until the pause test lifts this, so the collateral below is these two markets' alone.
      h.paused.add("tokyo-yasukuni");
    });

    test("once trading ends, takes its liquidity out, then turns equal YES and NO back into collateral", async () => {
      env.chain.setTime(wA);
      const first = await tick();
      expect(kinds(first)).toContain("withdraw");
      const { market } = await marketOn(h, wA);
      expect((await env.chain.accounts([pmAmmPda.lpPosition(market.pmAmmMarket, h.payer.publicKey)]))[0]).toBeNull();
      const t = outcomeTokenAccounts(market.pmAmmMarket, h.payer.publicKey);
      const [yes, no] = [(await tokenBalance(env.chain, t.userYes))!, (await tokenBalance(env.chain, t.userNo))!];
      expect(yes > 0n && no > 0n).toBe(true);
      const before = await usdcOf(h);
      expect(kinds(await tick())).toContain("redeemPair");
      const pair = yes < no ? yes : no;
      expect([(await tokenBalance(env.chain, t.userYes))!, (await tokenBalance(env.chain, t.userNo))!]).toEqual([
        yes - pair,
        no - pair,
      ]);
      expect((await usdcOf(h)) - before).toBe(pair);
    });

    test("resolves from the final value, and leaves no outcome tokens or token accounts behind", async () => {
      const { market } = await marketOn(h, wA);
      const t = outcomeTokenAccounts(market.pmAmmMarket, h.payer.publicKey);
      const [yes, no] = [(await tokenBalance(env.chain, t.userYes))!, (await tokenBalance(env.chain, t.userNo))!];
      await verify(h, verifiers, wA, [57n, 57n]);
      const r = (await round(h, wA))!;
      env.chain.setTime(Number(r.revealEnd));
      const seen = [...kinds(await tick()), ...kinds(await tick()), ...kinds(await tick())];
      expect(seen).toContain("finalize");
      expect(seen).toContain("resolve");
      expect((await marketOn(h, wA)).market.status).toBe("yes"); // 57 > 55
      // The remainder after the pairs went back: a YES remainder is redeemed; empty accounts are closed for their rent.
      if (yes > 0n) expect(seen).toContain("redeem");
      if (yes === 0n || no === 0n) expect(seen).toContain("closeTokenAccounts");
      expect(await env.chain.accounts([t.userYes, t.userNo])).toEqual([null, null]);
      // No trades: the 50 mUSDC seed came back, but for pm-AMM's fixed-point truncation (at most a base unit).
      expect(950n * USDC - (await usdcOf(h))).toBeLessThanOrEqual(1n);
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
  // Rounds open only an hour ahead, and once the market is open the keeper serves no feed: the windows the market
  // rolls onto have no round unless the keeper opens them because the market follows them.
  const h = await marketHarness({ roundLeadSecs: HOUR });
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
    const { actions, alerts, failed } = await keeper.tick();
    expect(failed).toBe(0);
    expect(actions.filter((a) => a.kind === "openRound")).toMatchObject([{ why: "followed", windowStart: BigInt(w) }]);
    expect(outcome((await round(h, w))!)).toEqual({ kind: "failed", reason: "notOpened" });
    // Unresolved for hours after its window: alerted.
    expect(alerts.filter((a) => a.kind === "unresolvedMarket").length).toBe(1);
    await keeper.tick();
    expect(await market()).toMatchObject({ windowStart: BigInt(w + 600), attempts: 3 });
  });

  test("past the open horizon a missing round proves the window never had one: resolve rolls without opening", async () => {
    const w = wA + 1200;
    env.chain.setTime(w + OPEN_HORIZON);
    const { actions, failed } = await keeper.tick();
    expect(failed).toBe(0);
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
    const m = (await markets(h))[0]!;
    const sent = await env.chain
      .send(
        [
          await pmammIx.resolve({
            market: m.address,
            pmAmmMarket: m.market.pmAmmMarket,
            feed: m.market.feed,
            windowStart: m.market.windowStart,
          }),
        ],
        [env.admin],
      )
      .catch((e) => e);
    expect((sent as { errorName?: string }).errorName).toBe("roundExpired");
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
    expect(first.actions.filter((a) => a.kind === "resolve" && a.market.market.windowStart === BigInt(wA)).length).toBe(
      1,
    );
    expect(first.actions.filter((a) => a.kind === "closeRound" && a.windowStart === BigInt(wA))).toEqual([]);
    const second = await keeper.tick();
    expect(second.actions.filter((a) => a.kind === "closeRound" && a.windowStart === BigInt(wA)).length).toBe(1);
    expect(await round(h, wA)).toBeNull();
  });
});

describe("someone else resolves before the keeper takes its liquidity out", async () => {
  const h = await marketHarness({ roundLeadSecs: HOUR });
  const { env } = h;
  const keeper = h.keeper();
  const w = T0 + HOUR;

  test("the keeper recovers its tokens through the residual path and redeems them", async () => {
    await keeper.tick();
    await keeper.tick();
    h.paused.add("tokyo-yasukuni"); // this market only
    const { address, market } = await marketOn(h, w);
    // The keeper is away from the window start until after a third party has finalized and resolved.
    const verifiers = [await env.addVerifier(), await env.addVerifier()];
    await verify(h, verifiers, w, [10n, 10n]);
    env.chain.setTime(Number((await round(h, w))!.revealEnd));
    const commits = (await import("@parallax/chain")).commitsOfRound;
    await env.chain.send(
      [
        await oracleIx.finalize({
          mint: env.mint,
          feed: h.feed,
          round: oraclePda.round(h.feed, w),
          revealedCommits: allDecoded(await commits(env.chain, oraclePda.round(h.feed, w))).map((c) => c.address),
        }),
        await pmammIx.resolve({
          market: address,
          pmAmmMarket: market.pmAmmMarket,
          feed: h.feed,
          windowStart: BigInt(w),
        }),
      ],
      [env.admin],
    );
    expect((await markets(h)).find((x) => x.address.equals(address))!.market.status).toBe("no");
    const position = pmAmmPda.lpPosition(market.pmAmmMarket, h.payer.publicKey);
    expect((await env.chain.accounts([position]))[0]).not.toBeNull();

    const first = await keeper.tick();
    expect(first.failed).toBe(0);
    expect(kinds(first)).toContain("claimResiduals");
    expect(kinds(first)).not.toContain("withdraw");
    const second = await keeper.tick();
    expect(second.failed).toBe(0);
    expect(kinds(second)).toContain("redeem");
    expect(kinds(await keeper.tick())).not.toContain("claimResiduals");
    // No trades: the whole seed came back (10 <= K: NO), but for pm-AMM's fixed-point truncation.
    expect(1000n * USDC - (await usdcOf(h))).toBeLessThanOrEqual(1n);
  });

  test("empty outcome-token accounts are closed although the position keeps its shares", async () => {
    // The position cannot be closed after resolution, but nothing accrues to it any more: accounts left empty (here
    // created by anyone, as the residual claim's own idempotent creation would) are closed for their rent.
    const { market } = await marketOn(h, w);
    const t = outcomeTokenAccounts(market.pmAmmMarket, h.payer.publicKey);
    expect((await env.chain.accounts([pmAmmPda.lpPosition(market.pmAmmMarket, h.payer.publicKey)]))[0]).not.toBeNull();
    await env.chain.send(
      [
        createAssociatedTokenAccountIdempotentInstruction(env.admin.publicKey, t.userYes, h.payer.publicKey, t.yesMint),
        createAssociatedTokenAccountIdempotentInstruction(env.admin.publicKey, t.userNo, h.payer.publicKey, t.noMint),
      ],
      [env.admin],
    );
    const rents = (await env.chain.accounts([t.userYes, t.userNo])).reduce((n, a) => n + a!.lamports, 0);
    const [before] = await env.chain.accounts([h.payer.publicKey]);
    const result = await keeper.tick();
    expect(result.failed).toBe(0);
    expect(kinds(result)).toEqual(["closeTokenAccounts"]);
    expect(await env.chain.accounts([t.userYes, t.userNo])).toEqual([null, null]);
    const [after] = await env.chain.accounts([h.payer.publicKey]);
    expect(after!.lamports - before!.lamports).toBe(rents - 5000);
  });
});

describe("market ids", () => {
  test("are derived from the keeper's secret: deterministic for one keeper, unrelated across keepers", () => {
    const round = Keypair.generate().publicKey;
    const [a, b] = [Keypair.generate(), Keypair.generate()];
    expect(marketIds(a, round)).toEqual(marketIds(a, round));
    expect(new Set([...marketIds(a, round), ...marketIds(b, round)]).size).toBe(8);
  });

  test("a squatted id is skipped with an alert, and the market opens under the next", async () => {
    const h = await marketHarness({ roundLeadSecs: HOUR });
    const { env } = h;
    const keeper = h.keeper();
    await keeper.tick();
    const w = T0 + HOUR;
    const r = oraclePda.round(h.feed, w);
    // A squatter who knows the first id (here: the test does) creates a pm-AMM market under it first.
    const [first, second] = marketIds(h.payer, r);
    const squatter = Keypair.generate();
    env.chain.airdrop(squatter.publicKey, 10);
    const pm = pmAmmPda.market(first!);
    const yesMint = pmAmmPda.yesMint(pm);
    const noMint = pmAmmPda.noMint(pm);
    await env.chain.send(
      [
        pmAmmComputeLimit(),
        await pmAmmProgram.methods.initializeMarket!(new BN(first!.toString()), new BN(w), "squat", 5000)
          .accountsStrict({
            authority: squatter.publicKey,
            market: pm,
            collateralMint: COLLATERAL_MINT,
            yesMint,
            noMint,
            vault: pmAmmPda.vault(pm),
            yesMetadata: pmAmmPda.metadata(yesMint),
            noMetadata: pmAmmPda.metadata(noMint),
            tokenMetadataProgram: TOKEN_METADATA_PROGRAM_ID,
            systemProgram: SystemProgram.programId,
            tokenProgram: TOKEN_PROGRAM_ID,
            rent: SYSVAR_RENT_PUBKEY,
          })
          .instruction(),
      ],
      [squatter],
    );
    const { alerts, failed } = await keeper.tick();
    expect(failed).toBe(0);
    expect(alerts.filter((a) => a.kind === "marketId").length).toBe(1);
    const { market } = await marketOn(h, w);
    expect(market.pmAmmMarket.equals(pmAmmPda.market(second!))).toBe(true);
  });
});

describe("a market side that cannot be read", async () => {
  test("is alerted; rounds still open and finalize, but none closes and no market opens", async () => {
    const h = await marketHarness();
    const { env } = h;
    await h.keeper().tick();
    await h.keeper().tick(); // the T0 window, opened late (NotOpened) once a round shows the rent
    const failing = overrideChain(env.chain, {
      programAccounts: async (p, f) => {
        if (p.equals(PMAMM_PROGRAM_ID)) throw new Error("rpc: adapter accounts unavailable");
        return env.chain.programAccounts(p, f);
      },
    });
    // Far enough on that the T0 round (NotOpened at once) is past retention and windows are settling.
    env.chain.setTime(T0 + 13 * HOUR);
    const { actions, alerts, failed } = await h.keeper(failing).tick();
    expect(failed).toBe(0);
    expect(alerts.map((a) => a.kind)).toContain("marketRead");
    expect(kinds({ actions })).toContain("openRound");
    expect(kinds({ actions })).toContain("finalize");
    expect(kinds({ actions }).filter((k) => k === "closeRound" || k === "openMarket" || k === "resolve")).toEqual([]);
    // With the market side back, the closable rounds close.
    expect(kinds(await h.keeper().tick())).toContain("closeRound");
  });
});

describe("back after a market's round has settled", async () => {
  const h = await marketHarness({ roundLeadSecs: HOUR });
  const { env } = h;
  const keeper = h.keeper();
  const wA = T0 + HOUR;
  // Someone else opens the window after wA before the keeper does.
  await env.chain.send(
    [await oracleIx.openRound({ payer: env.admin.publicKey, feed: h.feed, windowStart: BigInt(wA + 600) })],
    [env.admin],
  );
  await keeper.tick();
  await keeper.tick();
  h.paused.add("tokyo-yasukuni");

  test("the keeper's liquidity comes out before its resolve, in the same tick", async () => {
    const { market } = await marketOn(h, wA);
    // Away from before the window until its round has settled (finalized by someone else).
    env.chain.setTime(Number((await round(h, wA))!.revealEnd));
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
    const result = await keeper.tick();
    expect(result.failed).toBe(0);
    const order = kinds(result);
    expect(order.indexOf("withdraw")).toBeGreaterThanOrEqual(0);
    expect(order.indexOf("withdraw")).toBeLessThan(order.indexOf("resolve"));
    expect((await env.chain.accounts([pmAmmPda.lpPosition(market.pmAmmMarket, h.payer.publicKey)]))[0]).toBeNull();
  });

  test("a round a market follows is cranked on a feed the keeper no longer serves and did not open", async () => {
    // The market rolled to wA + 600, whose round someone else opened; the keeper stops serving the feed.
    const next = wA + 600;
    expect((await marketOn(h, next)).market.attempts).toBe(2);
    expect((await round(h, next))!.payer.equals(env.admin.publicKey)).toBe(true);
    h.config.feeds.length = 0;
    env.chain.setTime(Number((await round(h, next))!.revealEnd));
    const { actions, failed } = await keeper.tick();
    expect(failed).toBe(0);
    expect(actions.filter((a) => a.kind === "finalize" && a.windowStart === BigInt(next)).length).toBe(1);
  });
});

describe("the keeper's own market, not yet in a lagging snapshot", () => {
  test("is found under its id, alerted on and not opened a second time; opens are bounded by trading's end", async () => {
    const h = await marketHarness({ roundLeadSecs: HOUR });
    const { env } = h;
    const deadlines: (number | undefined)[] = [];
    const recording = overrideChain(env.chain, {
      send: (ixs, signers, options) => {
        if (ixs.some((ix) => ix.programId.equals(PMAMM_PROGRAM_ID))) deadlines.push(options?.deadline);
        return env.chain.send(ixs, signers, options);
      },
    });
    const keeper = h.keeper(recording);
    await keeper.tick();
    await keeper.tick();
    const wA = T0 + HOUR;
    expect((await markets(h)).length).toBe(1);
    // pm-AMM wants end_ts (the window start) more than 300 s away when the market opens.
    expect(deadlines).toEqual([wA - 300]);
    // A node that does not show adapter Markets yet: the keeper plans the open again.
    const lagging = overrideChain(recording, {
      programAccounts: async (p, f) => (p.equals(PMAMM_PROGRAM_ID) ? [] : env.chain.programAccounts(p, f)),
    });
    const { actions, alerts, failed } = await h.keeper(lagging).tick();
    expect(failed).toBe(0);
    expect(kinds({ actions })).toContain("openMarket");
    expect(alerts.filter((a) => a.kind === "marketId").map((a) => a.message)).toEqual([
      expect.stringContaining("already open"),
    ]);
    expect((await markets(h)).length).toBe(1);
    expect(deadlines.length).toBe(1);
  });
});

describe("an adapter market already at the keeper's id", () => {
  test("is the keeper's only if it is on the same round; on another round the id is skipped", async () => {
    const h = await marketHarness({ roundLeadSecs: HOUR });
    const { env } = h;
    const keeper = h.keeper();
    await keeper.tick();
    const wA = T0 + HOUR;
    const [first, second] = marketIds(h.payer, oraclePda.round(h.feed, wA));
    // Someone who learned the keeper's first id for wA opens an adapter market under it on another round.
    const other = T0 + 3000;
    await env.chain.send(
      [
        pmAmmComputeLimit(),
        await pmammIx.openMarket({
          payer: env.admin.publicKey,
          feed: h.feed,
          round: oraclePda.round(h.feed, other),
          marketId: first!,
          threshold: 54n,
        }),
      ],
      [env.admin],
    );
    const { alerts, failed } = await keeper.tick();
    expect(failed).toBe(0);
    expect(alerts.filter((a) => a.kind === "marketId").length).toBe(1);
    expect((await marketOn(h, wA)).market.pmAmmMarket.equals(pmAmmPda.market(second!))).toBe(true);
  });
});

describe("opening a market", () => {
  test("opens and seeds it in one transaction at Solana's compute maximum, which open_market's own limit cannot cover", async () => {
    const h = await marketHarness({ roundLeadSecs: HOUR });
    const { env } = h;
    const sent: { ixs: TransactionInstruction[]; signature: string }[] = [];
    const recording = overrideChain(env.chain, {
      send: async (ixs, signers, options) => {
        const signature = await env.chain.send(ixs, signers, options);
        sent.push({ ixs: [...ixs], signature });
        return signature;
      },
    });
    const keeper = h.keeper(recording);
    await keeper.tick();
    sent.length = 0;
    const { actions, failed } = await keeper.tick();
    expect(failed).toBe(0);
    expect(kinds({ actions }).filter((k) => k === "openMarket").length).toBe(1);
    const opens = sent.filter((x) => x.ixs.some((ix) => ix.programId.equals(PMAMM_PROGRAM_ID)));
    expect(opens.length).toBe(1);
    const [open] = opens;
    expect(open!.ixs.map((ix) => ix.programId.toBase58())).toEqual(
      [ComputeBudgetProgram.programId, ASSOCIATED_TOKEN_PROGRAM_ID, PMAMM_PROGRAM_ID, PM_AMM_PROGRAM_ID].map((p) =>
        p.toBase58(),
      ),
    );
    expect(ComputeBudgetInstruction.decodeSetComputeUnitLimit(open!.ixs[0]!).units).toBe(PM_AMM_COMPUTE_UNITS);
    const consumed = (env.svm.getTransaction(open!.signature as never) as TransactionMetadata).computeUnitsConsumed();
    expect(consumed).toBeGreaterThan(BigInt(OPEN_MARKET_COMPUTE_UNITS));
    expect(consumed).toBeLessThanOrEqual(BigInt(PM_AMM_COMPUTE_UNITS));
    // Seeded: the keeper's position holds the deposit's shares.
    const { market } = await marketOn(h, T0 + HOUR);
    const [position] = await env.chain.accounts([pmAmmPda.lpPosition(market.pmAmmMarket, h.payer.publicKey)]);
    expect(decodeLpPosition(position!).shares).toBeGreaterThan(0n);
    // Tradeable: the creator-fee account pm-AMM's swaps pay into exists from the deployment's first market on.
    const feeAccount = getAssociatedTokenAddressSync(COLLATERAL_MINT, pmammPda.authority(), true);
    expect(await tokenBalance(env.chain, feeAccount)).toBe(0n);
  });

  test("a seed that fails leaves no market behind", async () => {
    const h = await marketHarness({ roundLeadSecs: HOUR });
    const { env } = h;
    const own = getAssociatedTokenAddressSync(COLLATERAL_MINT, h.payer.publicKey);
    const sink = await env.fund(Keypair.generate().publicKey, 0n);
    // The keeper planned the open with its collateral in hand; it is gone by the time the transaction runs.
    const draining = overrideChain(env.chain, {
      send: async (ixs, signers, options) => {
        if (ixs.some((ix) => ix.programId.equals(PMAMM_PROGRAM_ID))) {
          const balance = (await tokenBalance(env.chain, own))!;
          await env.chain.send([createTransferInstruction(own, sink, h.payer.publicKey, balance)], [h.payer]);
        }
        return env.chain.send(ixs, signers, options);
      },
    });
    const keeper = h.keeper(draining);
    await keeper.tick();
    const { actions, failed } = await keeper.tick();
    expect(kinds({ actions }).filter((k) => k === "openMarket").length).toBe(1);
    expect(failed).toBe(1);
    expect(await markets(h)).toEqual([]);
    const round = oraclePda.round(h.feed, T0 + HOUR);
    const pms = marketIds(h.payer, round).map((id) => pmAmmPda.market(id));
    expect(await env.chain.accounts([...pms, ...pms.map((pm) => pmammPda.market(pm))])).toEqual(
      Array(2 * pms.length).fill(null),
    );
  });
});

describe("a round side that cannot be read", () => {
  test("an undecodable commit fails it loudly: no round duty runs, market duties still do", async () => {
    const h = await marketHarness();
    const { env } = h;
    await h.keeper().tick();
    await h.keeper().tick(); // markets on 10:00 and 11:00
    const wA = T0 + HOUR;
    await verify(h, [await env.addVerifier(), await env.addVerifier()], wA, [57n, 57n]);
    // Reveals are in and trading on wA's market has ended: finalize and the keeper's withdrawal are both due.
    env.chain.setTime(Number((await round(h, wA))!.revealEnd));
    // An account of the oracle's with a Commit's discriminator on wA's round that does not decode as a Commit.
    const roundAddress = oraclePda.round(h.feed, wA);
    const data = new Uint8Array(fieldOffset("oracle", "commit", "round") + 32 + 3);
    data.set(oracleDiscriminator("commit"), 0);
    data.set(roundAddress.toBytes(), fieldOffset("oracle", "commit", "round"));
    const junk = Keypair.generate().publicKey;
    const place = (owner: PublicKey) =>
      env.svm.setAccount({
        address: address(junk.toBase58()),
        data,
        executable: false,
        lamports: lamports(env.svm.minimumBalanceForRentExemption(BigInt(data.length))),
        programAddress: address(owner.toBase58()),
        space: BigInt(data.length),
      });
    place(ORACLE_PROGRAM_ID);
    const { actions, alerts, failed } = await h.keeper().tick();
    expect(failed).toBe(0);
    expect(alerts.filter((a) => a.kind === "roundRead").map((a) => a.message)).toEqual([
      expect.stringContaining("commit"),
    ]);
    expect(kinds({ actions })).toContain("withdraw");
    const roundDuties = [
      "finalize",
      "openRound",
      "closeCommit",
      "closeRound",
      "syncRoundSource",
      "resolve",
      "openMarket",
    ];
    expect(kinds({ actions }).filter((k) => roundDuties.includes(k))).toEqual([]);
    expect(outcome((await round(h, wA))!).kind).toBe("pending");
    // The account gone, the round finalizes with both reveals.
    place(SystemProgram.programId);
    const next = await h.keeper().tick();
    expect(next.failed).toBe(0);
    expect(next.actions.filter((a) => a.kind === "finalize" && a.windowStart === BigInt(wA))).toMatchObject([
      { revealedCommits: { length: 2 } },
    ]);
    expect(outcome((await round(h, wA))!)).toMatchObject({ kind: "final", value: 57n });
  });
});

describe("a window the oracle would refuse a market on", () => {
  test("is not sent: the keeper plans with the oracle's own eligibility, so an hour short of samples opens nothing", async () => {
    const h = await harness({ markets: true, config: MARKET_CONFIG });
    await h.env.setFeedRewarded(h.feed);
    // 10:00's hour has 2 samples (the oracle wants MIN_HOUR_SAMPLES = 3); 11:00's has the full history.
    await h.env.recordHistory(h.feed, (hr) => (hr === 10 ? hourly(hr).slice(0, 2) : hourly(hr)));
    await h.env.fund(h.payer.publicKey, 1000n * USDC);
    const opens: TransactionInstruction[][] = [];
    const recording = overrideChain(h.env.chain, {
      send: async (ixs, signers, options) => {
        if (ixs.some((ix) => ix.programId.equals(PMAMM_PROGRAM_ID))) opens.push([...ixs]);
        return h.env.chain.send(ixs, signers, options);
      },
    });
    const keeper = h.keeper(recording);
    await keeper.tick(); // rounds first
    const { failed } = await keeper.tick();
    expect(failed).toBe(0);
    expect((await markets(h)).map((m) => Number(m.market.windowStart))).toEqual([T0 + 2 * HOUR]);
    expect(opens.length).toBe(1);
  });

  test("a feed with nothing to trade and every window refused is alerted on, with the oracle's reason", async () => {
    const h = await harness({ markets: true, config: MARKET_CONFIG });
    await h.env.setFeedRewarded(h.feed);
    await h.env.recordHistory(h.feed, (hr) => hourly(hr).slice(0, 2)); // every hour short of samples
    await h.env.fund(h.payer.publicKey, 1000n * USDC);
    const keeper = h.keeper();
    await keeper.tick();
    const { actions, alerts } = await keeper.tick();
    expect(kinds({ actions })).not.toContain("openMarket");
    expect(alerts.filter((a) => a.kind === "marketsIneligible").map((a) => a.message)).toEqual([
      expect.stringContaining("ineligibleHourHistory"),
    ]);
  });

  test("a failure rate over the cap is named with its numbers, though an hour's shortfall comes first", async () => {
    const h = await harness({ markets: true, config: MARKET_CONFIG });
    await h.env.setFeedRewarded(h.feed);
    await h.env.recordHistory(h.feed, (hr) => hourly(hr).slice(0, 2)); // every hour short of samples: 48 clean rounds
    await h.env.recordFailures(h.feed, 6n); // 6 of 54 recorded: 11.11%
    await h.env.fund(h.payer.publicKey, 1000n * USDC);
    const keeper = h.keeper();
    await keeper.tick();
    const { alerts } = await keeper.tick();
    expect(alerts.filter((a) => a.kind === "marketsIneligible").map((a) => a.message)).toEqual([
      expect.stringMatching(
        /refuse \(ineligibleHourHistory\); every window is refused while 6 of 54 recorded rounds failed \(11\.11%, over the cap\): ineligibleFailureRate$/,
      ),
    ]);
  });

  test("a feed with no history at all (as after a new stats epoch) is alerted on too", async () => {
    const h = await harness({ markets: true, config: MARKET_CONFIG });
    await h.env.setFeedRewarded(h.feed);
    await h.env.fund(h.payer.publicKey, 1000n * USDC);
    const keeper = h.keeper();
    await keeper.tick();
    const { actions, alerts } = await keeper.tick();
    expect(kinds({ actions })).not.toContain("openMarket");
    expect(alerts.filter((a) => a.kind === "marketsIneligible").map((a) => a.message)).toEqual([
      expect.stringContaining("ineligible"),
    ]);
  });

  test("is not alerted when an eligible window is stopped by the wallet's budget, not by the oracle", async () => {
    const h = await harness({ markets: true, config: MARKET_CONFIG });
    await h.env.setFeedRewarded(h.feed);
    await h.env.recordHistory(h.feed, (hr) => (hr === 10 ? hourly(hr).slice(0, 2) : hourly(hr)));
    await h.env.fund(h.payer.publicKey, 10n * USDC); // below the 50 mUSDC seed: 11:00 is eligible but cannot be paid for
    const keeper = h.keeper();
    await keeper.tick();
    const { actions, alerts } = await keeper.tick();
    expect(kinds({ actions })).not.toContain("openMarket");
    expect(alerts.map((a) => a.kind)).not.toContain("marketsIneligible");
  });

  test("is not alerted while the feed has a market, or one opens", async () => {
    const h = await harness({ markets: true, config: MARKET_CONFIG });
    await h.env.setFeedRewarded(h.feed);
    await h.env.recordHistory(h.feed, (hr) => (hr === 10 ? hourly(hr).slice(0, 2) : hourly(hr)));
    await h.env.fund(h.payer.publicKey, 1000n * USDC);
    const keeper = h.keeper();
    await keeper.tick();
    for (let i = 0; i < 3; i++)
      expect((await keeper.tick()).alerts.map((a) => a.kind)).not.toContain("marketsIneligible");
  });
});
