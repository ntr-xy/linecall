// An adapter market end to end against the adapter's SBF build and the pinned pm-AMM and Metaplex binaries, built only
// from this package's builders: open (with the adapter's compute limit) and seed on a pending round, resolve once the round is final (each with its
// adapter event), and unwind the liquidity to collateral.

import { commitment, Reveal } from "@parallax/core";
import { createAssociatedTokenAccountIdempotentInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { ComputeBudgetProgram } from "@solana/web3.js";
import { describe, expect, test } from "bun:test";
import {
  allDecoded,
  COLLATERAL_MINT,
  commitsOfRound,
  decodeLpPosition,
  decodePmAmmMarket,
  fetchOracleAccount,
  fetchPmammAccount,
  isProgramError,
  lpPositionsOf,
  unresolvedMarkets,
  openMarketTransaction,
  oracleIx,
  outcomeTokenAccounts,
  pmAmmIx,
  pmAmmPda,
  pmammIx,
  pmammPda,
  tokenBalance,
  transactionEvents,
} from "../src";
import { OracleEnv, T0 } from "../src/testing";

const SPEC = new Uint8Array(32).fill(0xb7);
const ROOT = new Uint8Array(32).fill(0x0c);
const HISTORY = [35n, 57n, 41n, 47n, 52n, 38n, 44n, 49n, 40n, 46n, 43n, 50n];
const USDC = 1_000_000n;

describe("a market, end to end", async () => {
  const env = await OracleEnv.create({ markets: true });
  const { chain, admin } = env;
  const feed = await env.registerFeed({ name: "tokyo-yasukuni", specHash: SPEC });
  await env.setFeedRewarded(feed);
  await env.recordHistory(feed, HISTORY);
  const verifiers = [await env.addVerifier(), await env.addVerifier()];
  const windowStart = T0 + 1800;
  const round = await env.openRound(feed, windowStart);
  const marketId = 77n;
  const pmAmmMarket = pmAmmPda.market(marketId);
  const market = pmammPda.market(pmAmmMarket);
  const collateral = getAssociatedTokenAddressSync(COLLATERAL_MINT, admin.publicKey);
  /** The adapter's events in a successful transaction. */
  const adapterEvents = (signature: string) => {
    const got = transactionEvents(chain.transaction(signature));
    if (got.status !== "ok") throw new Error("a sent transaction failed");
    return got.events.filter((e) => e.program === "pmamm");
  };
  const resolve = async () =>
    chain.send([await pmammIx.resolve({ market, pmAmmMarket, feed, windowStart: BigInt(windowStart) })], [admin]);

  test("an ineligible threshold is refused with the oracle's error name, passed through the adapter", async () => {
    const ixs = await openMarketTransaction({ payer: admin.publicKey, feed, round, marketId, threshold: 0n });
    const err = await chain.send(ixs, [admin]).catch((e) => e);
    expect(isProgramError(err, "ineligibleThreshold")).toBe(true);
  });

  test("opens within the adapter's compute limit, then seeds", async () => {
    await env.fund(admin.publicKey, 100n * USDC);
    const opened = await chain.send(
      await openMarketTransaction({ payer: admin.publicKey, feed, round, marketId, threshold: 45n }),
      [admin],
    );
    expect(adapterEvents(opened)).toMatchObject([
      { name: "marketOpened", data: { market, pmAmmMarket, marketId, round, threshold: 45n } },
    ]);
    // pm-AMM's deposit needs more than the default 200 000 CU; it has no measured limit, so it gets the most.
    await chain.send(
      [
        ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }),
        await pmAmmIx.depositLiquidity({ signer: admin.publicKey, pmAmmMarket, amount: 50n * USDC }),
      ],
      [admin],
    );
    const m = (await fetchPmammAccount(chain, "market", market))!;
    expect([m.threshold, m.windowStart, m.status]).toEqual([45n, BigInt(windowStart), "unresolved"]);
    const [lp] = await chain.accounts([pmAmmPda.lpPosition(pmAmmMarket, admin.publicKey)]);
    expect(decodeLpPosition(lp!).shares > 0n).toBe(true);
    expect(allDecoded(await lpPositionsOf(chain, admin.publicKey)).map((p) => p.account.market.toBase58())).toEqual([
      pmAmmMarket.toBase58(),
    ]);
    expect((await unresolvedMarkets(chain)).map((x) => x.address.toBase58())).toEqual([market.toBase58()]);
    expect(await tokenBalance(chain, collateral)).toBe(50n * USDC);
  });

  test("once trading has ended, the liquidity comes out as outcome tokens and the position closes", async () => {
    chain.setTime(windowStart + 60);
    const { userYes, userNo, yesMint, noMint } = outcomeTokenAccounts(pmAmmMarket, admin.publicKey);
    const position = pmAmmPda.lpPosition(pmAmmMarket, admin.publicKey);
    const [lp] = await chain.accounts([position]);
    await chain.send(
      [
        createAssociatedTokenAccountIdempotentInstruction(admin.publicKey, userYes, admin.publicKey, yesMint),
        createAssociatedTokenAccountIdempotentInstruction(admin.publicKey, userNo, admin.publicKey, noMint),
        await pmAmmIx.withdrawLiquidity({ signer: admin.publicKey, pmAmmMarket, shares: decodeLpPosition(lp!).shares }),
      ],
      [admin],
    );
    expect((await chain.accounts([position]))[0]).toBeNull();
    expect(await lpPositionsOf(chain, admin.publicKey)).toEqual([]);
    // Equal YES and NO go back to collateral before resolution, leaving one side: what resolution decides.
    const [yes, no] = [(await tokenBalance(chain, userYes))!, (await tokenBalance(chain, userNo))!];
    const pair = yes < no ? yes : no;
    expect(pair > 0n).toBe(true);
    await chain.send([await pmAmmIx.redeemPair({ signer: admin.publicKey, pmAmmMarket, amount: pair })], [admin]);
    expect([(await tokenBalance(chain, userYes))!, (await tokenBalance(chain, userNo))!]).toEqual([
      yes - pair,
      no - pair,
    ]);
    expect(await tokenBalance(chain, collateral)).toBe(50n * USDC + pair);
  });

  test("resolve waits for the round, then settles from its final value", async () => {
    expect(isProgramError(await resolve().catch((e) => e), "roundPending")).toBe(true);

    const r = (await fetchOracleAccount(chain, "round", round))!;
    const reveal = Reveal.of(57n, ROOT, "ok");
    const salt = new Uint8Array(32).fill(9);
    chain.setTime(Number(r.commitStart));
    for (const { authority, verifier } of verifiers) {
      const c = commitment({ round: round.toBytes(), verifier: verifier.toBytes(), reveal, salt });
      await chain.send(
        [await oracleIx.commit({ operator: authority.publicKey, verifier, round, commitment: c })],
        [authority],
      );
    }
    chain.setTime(Number(r.commitEnd));
    for (const { authority, verifier } of verifiers)
      await chain.send(
        [await oracleIx.reveal({ operator: authority.publicKey, verifier, round, reveal, salt })],
        [authority],
      );
    chain.setTime(Number(r.revealEnd));
    const revealedCommits = (await commitsOfRound(chain, round)).map((c) => c.address);
    await chain.send([await oracleIx.finalize({ mint: env.mint, feed, round, revealedCommits })], [admin]);

    expect(adapterEvents(await resolve())).toMatchObject([
      { name: "marketResolved", data: { market, outcome: "yes", value: 57n, attempts: 1 } },
    ]);
    expect((await fetchPmammAccount(chain, "market", market))!.status).toBe("yes");
    const [pm] = await chain.accounts([pmAmmMarket]);
    expect(decodePmAmmMarket(pm!)).toMatchObject({ resolved: true, winningSide: 1, marketId });
  });

  test("the winning tokens redeem for collateral and the token accounts close", async () => {
    const { userYes, userNo } = outcomeTokenAccounts(pmAmmMarket, admin.publicKey);
    await chain.send([await pmAmmIx.claimWinnings({ signer: admin.publicKey, pmAmmMarket })], [admin]);
    expect(await chain.accounts([userYes, userNo])).toEqual([null, null]);
    // No trades: the whole deposit comes back.
    const back = (await tokenBalance(chain, collateral))! - 50n * USDC;
    expect(back).toBe(50n * USDC);
  });
});
