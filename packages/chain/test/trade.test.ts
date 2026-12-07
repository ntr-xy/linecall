// A player's buy and collect transactions (trade.ts) against the adapter's SBF build and the pinned pm-AMM binary, on a
// market seeded like the keeper's (50 mUSDC): buys within pm-AMM's limit with headroom on its costly path (time passing
// between trades, so each accrues; prices pushed to the extremes; the last seconds of trading), a buy creates both
// outcome accounts, and every way of holding a resolved market collects to closed accounts with the rent back.

import { commitment, Reveal } from "@parallax/core";
import {
  createAssociatedTokenAccountIdempotentInstruction,
  createCloseAccountInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { ComputeBudgetInstruction, Keypair, type PublicKey } from "@solana/web3.js";
import type { TransactionMetadata } from "litesvm";
import { describe, expect, test } from "bun:test";
import {
  buyTransaction,
  COLLATERAL_MINT,
  COLLECT_COMPUTE_UNITS,
  collectTransaction,
  commitsOfRound,
  fetchOracleAccount,
  fetchPmammAccount,
  openMarketTransaction,
  oracleIx,
  outcomeHolding,
  outcomeTokenAccounts,
  PM_AMM_COMPUTE_UNITS,
  PM_AMM_PROGRAM_ID,
  pmAmmComputeLimit,
  ProgramError,
  PM_AMM_PROTOCOL_DAO,
  pmAmmIx,
  pmAmmPda,
  pmammIx,
  pmammPda,
  tokenBalance,
  type Side,
} from "../src";
import { OracleEnv, T0 } from "../src/testing";

const SPEC = new Uint8Array(32).fill(0xb7);
const ROOT = new Uint8Array(32).fill(0x0c);
const HISTORY = [35n, 57n, 41n, 47n, 52n, 38n, 44n, 49n, 40n, 46n, 43n, 50n];
const USDC = 1_000_000n;
/** A limit must exceed the most any transaction of the sweep consumed by at least this factor. */
const HEADROOM = 1.25;
/** The keeper's default seed (apps/keeper `markets.seedUsdc`): the thinnest market players meet. */
const SEED = 50n * USDC;

describe("a player's trades", async () => {
  const env = await OracleEnv.create({ markets: true });
  const { chain, admin, svm } = env;
  const feed = await env.registerFeed({ name: "tokyo-yasukuni", specHash: SPEC });
  await env.setFeedRewarded(feed);
  await env.recordHistory(feed, HISTORY);
  const verifiers = [await env.addVerifier(), await env.addVerifier()];
  const windowStart = T0 + 1800;
  const round = await env.openRound(feed, windowStart);
  const marketId = 78n;
  const pmAmmMarket = pmAmmPda.market(marketId);
  const market = pmammPda.market(pmAmmMarket);
  await env.fund(admin.publicKey, 1_000n * USDC);
  // What the keeper's market opening also creates: the fee accounts every swap pays into.
  await chain.send(
    [pmammPda.authority(), PM_AMM_PROTOCOL_DAO].map((owner) =>
      createAssociatedTokenAccountIdempotentInstruction(
        admin.publicKey,
        getAssociatedTokenAddressSync(COLLATERAL_MINT, owner, true),
        owner,
        COLLATERAL_MINT,
      ),
    ),
    [admin],
  );
  // openMarketTransaction's compute limit is measured for it alone.
  await chain.send(await openMarketTransaction({ payer: admin.publicKey, feed, round, marketId, threshold: 45n }), [
    admin,
  ]);
  await chain.send(
    [pmAmmComputeLimit(), await pmAmmIx.depositLiquidity({ signer: admin.publicKey, pmAmmMarket, amount: SEED })],
    [admin],
  );

  const consumed = (signature: string) =>
    (svm.getTransaction(signature as never) as TransactionMetadata).computeUnitsConsumed();
  const player = async (usdc: bigint) => {
    const p = Keypair.generate();
    chain.airdrop(p.publicKey, 1);
    await env.fund(p.publicKey, usdc);
    return p;
  };
  const lamports = async (owner: PublicKey) => (await chain.accounts([owner]))[0]!.lamports;
  const collateral = (owner: PublicKey) => tokenBalance(chain, getAssociatedTokenAddressSync(COLLATERAL_MINT, owner));
  /** Buys at chain time `at` (unix s); the compute units it consumed. */
  const buy = async (p: Keypair, side: Side, amountIn: bigint, at: number) => {
    chain.setTime(at);
    const ixs = await buyTransaction({ signer: p.publicKey, pmAmmMarket, side, amountIn, minOutput: 1n });
    return consumed(await chain.send(ixs, [p]));
  };
  const collect = async (p: Keypair) => {
    const ixs = await collectTransaction({
      signer: p.publicKey,
      pmAmmMarket,
      holding: await outcomeHolding(chain, pmAmmMarket, p.publicKey),
    });
    return ixs === null ? null : consumed(await chain.send(ixs, [p]));
  };

  const winner = await player(100n * USDC);
  const loser = await player(100n * USDC);
  const seller = await player(100n * USDC);
  const oneAccount = await player(100n * USDC);
  const allIn = await player(10n * USDC);
  const bystander = await player(100n * USDC);
  const fee = 5_000;
  const startLamports = new Map<string, number>();
  for (const p of [winner, loser, seller, oneAccount])
    startLamports.set(p.publicKey.toBase58(), await lamports(p.publicKey));

  test("a buy creates both outcome accounts and lands within its compute limit", async () => {
    const ixs = await buyTransaction({
      signer: winner.publicKey,
      pmAmmMarket,
      side: "yes",
      amountIn: USDC,
      minOutput: 1n,
    });
    expect(ComputeBudgetInstruction.decodeSetComputeUnitLimit(ixs[0]!).units).toBe(PM_AMM_COMPUTE_UNITS);
    chain.setTime(T0 + 60);
    expect(consumed(await chain.send(ixs, [winner]))).toBeLessThanOrEqual(BigInt(PM_AMM_COMPUTE_UNITS));
    const held = await outcomeHolding(chain, pmAmmMarket, winner.publicKey);
    expect(held.yes! > 0n).toBe(true);
    expect(held.no).toBe(0n);
  });

  test("the players take their positions", async () => {
    await buy(winner, "yes", 20n * USDC, T0 + 120);
    await buy(loser, "no", 30n * USDC, T0 + 180);
    await buy(seller, "yes", 10n * USDC, T0 + 240);
    await buy(oneAccount, "yes", 10n * USDC, T0 + 300);
    // All in, then the emptied collateral account closed.
    await buy(allIn, "yes", 10n * USDC, T0 + 300);
    const allInCollateral = getAssociatedTokenAddressSync(COLLATERAL_MINT, allIn.publicKey);
    await chain.send([createCloseAccountInstruction(allInCollateral, allIn.publicKey, allIn.publicKey)], [allIn]);
    expect(await collateral(allIn.publicKey)).toBeNull();
    // The seller sells every YES back before trading ends; the other kept an empty NO account it then closed.
    const sellerYes = (await outcomeHolding(chain, pmAmmMarket, seller.publicKey)).yes!;
    await chain.send(
      [
        pmAmmComputeLimit(),
        await pmAmmIx.swap({
          signer: seller.publicKey,
          pmAmmMarket,
          direction: "yesToUsdc",
          amountIn: sellerYes,
          minOutput: 1n,
        }),
      ],
      [seller],
    );
    const { userNo } = outcomeTokenAccounts(pmAmmMarket, oneAccount.publicKey);
    await chain.send([createCloseAccountInstruction(userNo, oneAccount.publicKey, oneAccount.publicKey)], [oneAccount]);
    expect(await outcomeHolding(chain, pmAmmMarket, seller.publicKey)).toEqual({ yes: 0n, no: 0n });
    expect((await outcomeHolding(chain, pmAmmMarket, oneAccount.publicKey)).no).toBeNull();
  });

  test("pm-AMM's limit covers its costly path with headroom: accrual, extreme prices, the last seconds", async () => {
    // The same second as the last trade: no accrual, the cheap path.
    const cheap = await buy(await player(USDC), "yes", USDC, T0 + 300);
    const costs: bigint[] = [];
    let at = T0 + 300;
    for (const [side, amount, wait] of [
      ["yes", 1n, 30],
      ["no", 10n, 60],
      ["yes", 25n, 60],
      ["yes", 100n, 60],
      ["yes", 500n, 60], // the price pushed to its extreme
      ["yes", 1n, 60], // a tiny trade there
      ["no", 1n, 60],
      ["no", 25n, 300],
      ["no", 500n, 60], // and to the other extreme
      ["yes", 1n, 60],
    ] as const) {
      at += wait;
      costs.push(await buy(await player(amount * USDC), side, amount * USDC, at));
    }
    costs.push(await buy(await player(USDC), "yes", USDC, windowStart - 5));
    costs.push(await buy(await player(25n * USDC), "no", 25n * USDC, windowStart - 2));
    const most = costs.reduce((a, b) => (b > a ? b : a));
    // The sweep measures the accrual path (a sweep without time passing measured ~200k and set a limit that refused
    // every real buy).
    expect(costs.every((c) => c > cheap)).toBe(true);
    expect(most).toBeGreaterThan(500_000n);
    expect(Number(most) * HEADROOM).toBeLessThanOrEqual(PM_AMM_COMPUTE_UNITS);
  });

  test("the market resolves YES on its round's value", async () => {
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
    await chain.send([await pmammIx.resolve({ market, pmAmmMarket, feed, windowStart: BigInt(windowStart) })], [admin]);
    expect((await fetchPmammAccount(chain, "market", market))!.status).toBe("yes");
  });

  /** After collecting: both accounts closed, so the player's SOL is what it started with less the fees it paid. */
  const closedWithRentBack = async (p: Keypair, transactions: number) => {
    const t = outcomeTokenAccounts(pmAmmMarket, p.publicKey);
    expect(await chain.accounts([t.userYes, t.userNo])).toEqual([null, null]);
    expect(await lamports(p.publicKey)).toBe(startLamports.get(p.publicKey.toBase58())! - transactions * fee);
  };

  test("the winner is paid one collateral unit per YES, and the rent comes back", async () => {
    const yes = (await outcomeHolding(chain, pmAmmMarket, winner.publicKey)).yes!;
    const before = (await collateral(winner.publicKey))!;
    expect(await collect(winner)).toBeLessThanOrEqual(BigInt(COLLECT_COMPUTE_UNITS / HEADROOM));
    expect(await collateral(winner.publicKey)).toBe(before + yes);
    await closedWithRentBack(winner, 3);
  });

  test("the loser's NO is burned for nothing, and the rent comes back", async () => {
    const before = (await collateral(loser.publicKey))!;
    expect(await collect(loser)).toBeLessThanOrEqual(BigInt(COLLECT_COMPUTE_UNITS / HEADROOM));
    expect(await collateral(loser.publicKey)).toBe(before);
    await closedWithRentBack(loser, 2);
  });

  test("a player who sold out only closes the empty accounts (pm-AMM refuses an empty claim)", async () => {
    const empty = await chain
      .send([await pmAmmIx.claimWinnings({ signer: seller.publicKey, pmAmmMarket })], [seller])
      .catch((e) => e);
    expect(empty).toBeInstanceOf(ProgramError);
    expect([empty.programId?.toBase58(), empty.errorName]).toEqual([
      PM_AMM_PROGRAM_ID.toBase58(),
      "insufficientBalance",
    ]);
    const ixs = (await collectTransaction({
      signer: seller.publicKey,
      pmAmmMarket,
      holding: await outcomeHolding(chain, pmAmmMarket, seller.publicKey),
    }))!;
    expect(ixs.some((ix) => ix.programId.equals(PM_AMM_PROGRAM_ID))).toBe(false);
    expect(consumed(await chain.send(ixs, [seller]))).toBeLessThanOrEqual(BigInt(COLLECT_COMPUTE_UNITS / HEADROOM));
    await closedWithRentBack(seller, 4); // buy, sell, the refused claim (fees are paid on failure too), close
  });

  test("a missing outcome account is recreated so the claim can run, and its rent comes straight back", async () => {
    const yes = (await outcomeHolding(chain, pmAmmMarket, oneAccount.publicKey)).yes!;
    const before = (await collateral(oneAccount.publicKey))!;
    expect(await collect(oneAccount)).toBeLessThanOrEqual(BigInt(COLLECT_COMPUTE_UNITS / HEADROOM));
    expect(await collateral(oneAccount.publicKey)).toBe(before + yes);
    await closedWithRentBack(oneAccount, 3);
  });

  test("a player who closed their collateral account is still paid (it is recreated for the claim)", async () => {
    const yes = (await outcomeHolding(chain, pmAmmMarket, allIn.publicKey)).yes!;
    expect(await collect(allIn)).toBeLessThanOrEqual(BigInt(COLLECT_COMPUTE_UNITS / HEADROOM));
    expect(await collateral(allIn.publicKey)).toBe(yes);
    const t = outcomeTokenAccounts(pmAmmMarket, allIn.publicKey);
    expect(await chain.accounts([t.userYes, t.userNo])).toEqual([null, null]);
  });

  test("nothing to collect without outcome accounts", async () => {
    expect(await collect(bystander)).toBeNull();
    expect(await collect(winner)).toBeNull();
  });
});
