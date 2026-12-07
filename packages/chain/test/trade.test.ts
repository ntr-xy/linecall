// A player's buy, cash-out and collect transactions (trade.ts) against the adapter's SBF build and the pinned pm-AMM
// binary, on a market seeded like the keeper's (50 mUSDC): buys and cash-outs within pm-AMM's limit with headroom on
// its costly path (time passing between trades, so each accrues; prices pushed to the extremes; the last seconds of
// trading), a buy creates both outcome accounts, a cash-out exits every way of holding a market (one side, equal sides,
// more of either side) for exactly what valuation.ts says the exit returns and closes them, and every way of holding a
// resolved market collects to closed accounts with the rent back.

import { commitment, Reveal } from "@parallax/core";
import {
  createAssociatedTokenAccountIdempotentInstruction,
  createBurnInstruction,
  createCloseAccountInstruction,
  createTransferInstruction,
  getAssociatedTokenAddressSync,
  TOKEN_PROGRAM_ID,
  unpackAccount,
  unpackMint,
} from "@solana/spl-token";
import { ComputeBudgetInstruction, Keypair, type PublicKey } from "@solana/web3.js";
import type { TransactionMetadata } from "litesvm";
import { describe, expect, test } from "bun:test";
import {
  buyTransaction,
  cashOutTransaction,
  COLLATERAL_MINT,
  COLLECT_COMPUTE_UNITS,
  collectTransaction,
  commitsOfRound,
  decodePmAmmMarket,
  answerExitSale,
  exitOf,
  exits,
  fetchOracleAccount,
  fetchPmammAccount,
  openMarketTransaction,
  oracleIx,
  outcomeHolding,
  outcomeTokenAccounts,
  PM_AMM_COMPUTE_UNITS,
  PM_AMM_PROGRAM_ID,
  pmAmmComputeLimit,
  openProfit,
  ProgramError,
  PM_AMM_PROTOCOL_DAO,
  pmAmmIx,
  pmAmmPda,
  pmammIx,
  pmammPda,
  planExit,
  planExitNow,
  quoteExitSale,
  SELL_DIRECTION,
  quoteSwap,
  tokenBalance,
  type Side,
  type SwapDirection,
} from "../src";
import { OracleEnv, T0 } from "../src/testing";

const SPEC = new Uint8Array(32).fill(0xb7);
const ROOT = new Uint8Array(32).fill(0x0c);
const HISTORY = [35n, 57n, 41n, 47n, 52n, 38n, 44n, 49n, 40n, 46n, 43n, 50n];
const USDC = 1_000_000n;
/** A limit must exceed the most any transaction of the sweep consumed by at least this factor. */
const HEADROOM = 1.25;
/** The keeper's default seed (operators/keeper `markets.seedUsdc`): the thinnest market players meet. */
const SEED = 50n * USDC;

/**
 * A deployment with one market seeded like the keeper's on a round whose window starts at T0 + 1800, opened at T0,
 * and the helpers a player's trades on it need.
 */
async function marketWorld() {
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
  /** What `p` holds, and how exiting it goes now by valuation.ts (`planExitNow` on the market as it stands). */
  const planOf = async (p: Keypair) => {
    const holding = await outcomeHolding(chain, pmAmmMarket, p.publicKey);
    const { market, supplies } = await pool();
    const at = BigInt(await chain.now());
    const plan = planExitNow(market, supplies, at, holding.yes ?? 0n, holding.no ?? 0n);
    return { holding, plan, market, supplies, at };
  };
  /** Sends `p`'s cash-out as planned; the compute units it consumed. */
  const sendCashOut = async (p: Keypair, planned: Awaited<ReturnType<typeof planOf>>, minOutput = 1n) => {
    const { holding, plan } = planned;
    const ixs = await cashOutTransaction({ signer: p.publicKey, pmAmmMarket, holding, plan, minOutput });
    return consumed(await chain.send(ixs, [p]));
  };
  /** Cashes `p` out at chain time `at` (unix s), planned then; the compute units it consumed. */
  const cashOut = async (p: Keypair, at: number) => {
    chain.setTime(at);
    return sendCashOut(p, await planOf(p));
  };
  /** Burns all but `keep` of `p`'s `side` (shaping a holding the way no buy can exactly). */
  const burnDownTo = async (p: Keypair, side: Side, keep: bigint) => {
    const t = outcomeTokenAccounts(pmAmmMarket, p.publicKey);
    const [account, mint] = side === "yes" ? [t.userYes, t.yesMint] : [t.userNo, t.noMint];
    const held = (await outcomeHolding(chain, pmAmmMarket, p.publicKey))[side]!;
    if (held > keep) await chain.send([createBurnInstruction(account, mint, p.publicKey, held - keep)], [p]);
  };
  /** The market's pm-AMM account, its mints' supplies and its vault, as they stand. */
  const pool = async () => {
    const { yesMint, noMint } = outcomeTokenAccounts(pmAmmMarket, admin.publicKey);
    const vault = pmAmmPda.vault(pmAmmMarket);
    const [m, y, n, v] = await chain.accounts([pmAmmMarket, yesMint, noMint, vault]);
    const supplies = {
      yesSupply: unpackMint(yesMint, { ...y!, data: Buffer.from(y!.data) }).supply,
      noSupply: unpackMint(noMint, { ...n!, data: Buffer.from(n!.data) }).supply,
      vault: unpackAccount(vault, { ...v!, data: Buffer.from(v!.data) }).amount,
    };
    return { market: decodePmAmmMarket(m!), supplies };
  };
  /** pm-AMM's maths (pm-amm-math.ts) on the market as it stands, at the chain's time: what the swap would do now. */
  const quote = async (direction: SwapDirection, amountIn: bigint) => {
    const { market, supplies } = await pool();
    return quoteSwap(market, supplies, BigInt(await chain.now()), direction, amountIn);
  };
  /** Which program refused, and with what: its error's name where we know its errors, else its code. */
  const refusal = (e: unknown) =>
    e instanceof ProgramError ? [e.programId?.toBase58(), e.errorName ?? e.code] : ["not a program error", String(e)];
  const collect = async (p: Keypair) => {
    const ixs = await collectTransaction({
      signer: p.publicKey,
      pmAmmMarket,
      holding: await outcomeHolding(chain, pmAmmMarket, p.publicKey),
    });
    return ixs === null ? null : consumed(await chain.send(ixs, [p]));
  };
  return {
    env,
    chain,
    admin,
    svm,
    feed,
    verifiers,
    windowStart,
    round,
    marketId,
    pmAmmMarket,
    market,
    consumed,
    player,
    lamports,
    collateral,
    buy,
    planOf,
    sendCashOut,
    cashOut,
    burnDownTo,
    pool,
    quote,
    refusal,
    collect,
  };
}

describe("a player's trades", async () => {
  const {
    env,
    chain,
    admin,
    svm,
    feed,
    verifiers,
    windowStart,
    round,
    marketId,
    pmAmmMarket,
    market,
    consumed,
    player,
    lamports,
    collateral,
    buy,
    planOf,
    sendCashOut,
    cashOut,
    burnDownTo,
    pool,
    quote,
    refusal,
    collect,
  } = await marketWorld();
  const winner = await player(100n * USDC);
  const loser = await player(100n * USDC);
  const seller = await player(100n * USDC);
  const oneAccount = await player(100n * USDC);
  const allIn = await player(10n * USDC);
  const bystander = await player(100n * USDC);
  const oneSide = await player(10n * USDC);
  const even = await player(10n * USDC);
  const moreYes = await player(20n * USDC);
  const moreNo = await player(20n * USDC);
  const refused = await player(10n * USDC);
  const dust = await player(10n * USDC);
  const fee = 5_000;
  const startLamports = new Map<string, number>();
  for (const p of [winner, loser, seller, oneAccount, oneSide, even, moreYes, moreNo, refused, dust])
    startLamports.set(p.publicKey.toBase58(), await lamports(p.publicKey));
  /** Both outcome accounts closed, so the player's SOL is what it started with less the fees it paid. */
  const closedWithRentBack = async (p: Keypair, transactions: number) => {
    const t = outcomeTokenAccounts(pmAmmMarket, p.publicKey);
    expect(await chain.accounts([t.userYes, t.userNo])).toEqual([null, null]);
    expect(await lamports(p.publicKey)).toBe(startLamports.get(p.publicKey.toBase58())! - transactions * fee);
  };
  /** The compute units of each cash-out case below, held to the sweep's headroom too. */
  const exitCosts: bigint[] = [];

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

  // The cash-outs below start in the same second as the last trade; the market then moves, and the sweep starts from
  // the last of them.
  const now = T0 + 300;
  const moved = now + 150;
  /**
   * How exiting `p`'s holding goes now (`planOf`), with its rest's quote on the market as the redemption leaves it; the
   * API's valuation of the holding (openProfit) is what the exit returns.
   */
  const exitQuote = async (p: Keypair) => {
    const planned = await planOf(p);
    const { holding, plan, market, supplies, at } = planned;
    const sale = plan.sold === null ? null : quoteExitSale(market, supplies, at, plan);
    expect(openProfit({ collateral: 0n, yes: plan.yes, no: plan.no }, market, supplies, at)).toBe(plan.returns);
    return { planned, holding, plan, sale, market, supplies };
  };

  test("cashing out one side sells all of it at the quote, recreating the accounts it needs, then closes both", async () => {
    // All in on YES, then the emptied collateral account and the empty NO account closed: the cash-out creates the
    // collateral account it pays into, and the NO account pm-AMM requires.
    await buy(oneSide, "yes", 10n * USDC, now);
    const t = outcomeTokenAccounts(pmAmmMarket, oneSide.publicKey);
    await chain.send(
      [
        createCloseAccountInstruction(
          getAssociatedTokenAddressSync(COLLATERAL_MINT, oneSide.publicKey),
          oneSide.publicKey,
          oneSide.publicKey,
        ),
        createCloseAccountInstruction(t.userNo, oneSide.publicKey, oneSide.publicKey),
      ],
      [oneSide],
    );
    const q = await exitQuote(oneSide);
    expect(q.holding.no).toBeNull();
    expect([q.plan.pairs, q.plan.sold?.side, q.plan.sold?.amount, q.plan.kept]).toEqual([
      0n,
      "yes",
      q.holding.yes!,
      null,
    ]);
    const ixs = await cashOutTransaction({
      signer: oneSide.publicKey,
      pmAmmMarket,
      holding: q.holding,
      plan: q.plan,
      minOutput: q.sale!.received,
    });
    expect(ComputeBudgetInstruction.decodeSetComputeUnitLimit(ixs[0]!).units).toBe(PM_AMM_COMPUTE_UNITS);
    exitCosts.push(consumed(await chain.send(ixs, [oneSide])));
    expect(q.plan.returns > 0n && q.plan.returns < q.holding.yes!).toBe(true); // a YES share sells for under 1 mUSDC
    expect(await collateral(oneSide.publicKey)).toBe(q.plan.returns);
    expect((await pool()).supplies).toEqual(q.sale!.supplies); // the sold YES burned, the payout out of the vault
    // The buy, the closes, the cash-out: every account's rent came back (the collateral account's went into it again).
    await closedWithRentBack(oneSide, 3);
    // A ticket with nothing left has nothing to collect, and nothing to cash out.
    expect(await collect(oneSide)).toBeNull();
    for (const holding of [
      { yes: null, no: null },
      { yes: 0n, no: 0n },
    ])
      expect(
        cashOutTransaction({
          signer: oneSide.publicKey,
          pmAmmMarket,
          holding,
          plan: planExit(exitOf(0n, 0n), null),
          minOutput: 0n,
        }),
      ).rejects.toThrow("nothing to cash out");
  });

  test("equal sides are redeemed one for one: no swap, no fee, the price untouched", async () => {
    await buy(even, "yes", 4n * USDC, now);
    await buy(even, "no", 4n * USDC, now);
    const h = await outcomeHolding(chain, pmAmmMarket, even.publicKey);
    await burnDownTo(even, h.yes! > h.no! ? "yes" : "no", h.yes! < h.no! ? h.yes! : h.no!);
    const q = await exitQuote(even);
    expect([q.plan.pairs, q.plan.rest, q.plan.returns]).toEqual([q.holding.yes!, null, q.holding.yes!]);
    const before = (await collateral(even.publicKey))!;
    const ixs = await cashOutTransaction({
      signer: even.publicKey,
      pmAmmMarket,
      holding: q.holding,
      plan: q.plan,
      minOutput: 0n,
    });
    expect(ixs.filter((ix) => ix.programId.equals(PM_AMM_PROGRAM_ID))).toHaveLength(1); // redeem_pair alone
    exitCosts.push(consumed(await chain.send(ixs, [even])));
    expect(await collateral(even.publicKey)).toBe(before + q.plan.pairs);
    const after = await pool();
    expect([after.market.reserveYes, after.market.reserveNo]).toEqual([q.market.reserveYes, q.market.reserveNo]);
    expect(after.supplies).toEqual({
      yesSupply: q.supplies.yesSupply - q.plan.pairs,
      noSupply: q.supplies.noSupply - q.plan.pairs,
      vault: q.supplies.vault - q.plan.pairs,
    });
    await closedWithRentBack(even, 4); // two buys, the burn, the cash-out
  });

  /** Cashes `p` out at the exact quote of its exit: it receives exactly what valuation.ts says. */
  const cashOutAtQuote = async (p: Keypair) => {
    const q = await exitQuote(p);
    const before = (await collateral(p.publicKey))!;
    const ixs = await cashOutTransaction({
      signer: p.publicKey,
      pmAmmMarket,
      holding: q.holding,
      plan: q.plan,
      minOutput: q.sale!.received,
    });
    expect(ixs.filter((ix) => ix.programId.equals(PM_AMM_PROGRAM_ID))).toHaveLength(2); // redeem_pair, then the swap
    exitCosts.push(consumed(await chain.send(ixs, [p])));
    expect(await collateral(p.publicKey)).toBe(before + q.plan.returns);
    expect((await pool()).supplies).toEqual(q.sale!.supplies);
    return q;
  };

  test("unequal sides: the pairs redeemed and the larger side's excess sold, for exactly the exit's quote", async () => {
    await buy(moreYes, "yes", 8n * USDC, now);
    await buy(moreYes, "no", 3n * USDC, now);
    const q = await cashOutAtQuote(moreYes);
    expect(q.plan.pairs > 0n && q.plan.sold!.side === "yes").toBe(true);
    await closedWithRentBack(moreYes, 3); // two buys, the cash-out
  });

  test("more NO than YES, after the market moved: the exit pays its quote at its own time (accrual included)", async () => {
    await buy(moreNo, "no", 6n * USDC, now);
    await buy(moreNo, "yes", 2n * USDC, now);
    const priceBefore = (await quote("usdcToYes", USDC)).priceBefore;
    await buy(await player(40n * USDC), "yes", 40n * USDC, now + 90);
    chain.setTime(moved);
    expect((await quote("usdcToYes", USDC)).priceBefore > priceBefore).toBe(true);
    const q = await cashOutAtQuote(moreNo);
    expect(q.plan.pairs > 0n && q.plan.sold!.side === "no").toBe(true);
    await closedWithRentBack(moreNo, 3);
  });

  test("a rest too small for pm-AMM to pay anything is kept: the pairs redeemed, the accounts left open for the payout", async () => {
    await buy(dust, "yes", 3n * USDC, moved);
    await buy(dust, "no", 3n * USDC, moved);
    const h = await outcomeHolding(chain, pmAmmMarket, dust.publicKey);
    const [larger, smaller]: [Side, bigint] = h.yes! > h.no! ? ["yes", h.no!] : ["no", h.yes!];
    // A single base unit of the larger side over the pairs.
    await burnDownTo(dust, larger, smaller + 1n);
    const q = await exitQuote(dust);
    expect(answerExitSale(q.market, q.supplies, BigInt(await chain.now()), q.plan)).toEqual({
      refused: "insufficientOutput",
    });
    expect([q.plan.pairs, q.plan.sold, q.plan.kept, q.plan.returns]).toEqual([
      smaller,
      null,
      { side: larger, direction: SELL_DIRECTION[larger], amount: 1n, refusal: "insufficientOutput", why: "dust" },
      smaller,
    ]);
    const before = (await collateral(dust.publicKey))!;
    const ixs = await cashOutTransaction({
      signer: dust.publicKey,
      pmAmmMarket,
      holding: q.holding,
      plan: q.plan,
      minOutput: 0n,
    });
    expect(ixs.filter((ix) => ix.programId.equals(PM_AMM_PROGRAM_ID))).toHaveLength(1); // redeem_pair alone
    exitCosts.push(consumed(await chain.send(ixs, [dust])));
    expect(await collateral(dust.publicKey)).toBe(before + smaller);
    // The rest rides: the accounts stay open, and with no pairs left there is nothing more to cash out now.
    expect(await outcomeHolding(chain, pmAmmMarket, dust.publicKey)).toEqual({ ...{ yes: 0n, no: 0n }, [larger]: 1n });
    const after = await planOf(dust);
    expect(exits(after.plan)).toBe(false);
    expect(
      cashOutTransaction({
        signer: dust.publicKey,
        pmAmmMarket,
        holding: after.holding,
        plan: after.plan,
        minOutput: 0n,
      }),
    ).rejects.toThrow("nothing to cash out");
  });

  test("an exit refused for its minimum, or for a holding read stale, leaves everything as it was: the redemption too", async () => {
    await buy(refused, "yes", 4n * USDC, moved);
    await buy(refused, "no", 2n * USDC, moved);
    const q = await exitQuote(refused);
    const before = await collateral(refused.publicKey);
    const send = async (holding: typeof q.holding, minOutput: bigint) => {
      const { market, supplies } = await pool();
      const plan = planExitNow(market, supplies, BigInt(await chain.now()), holding.yes!, holding.no!);
      return refusal(
        await chain
          .send(await cashOutTransaction({ signer: refused.publicKey, pmAmmMarket, holding, plan, minOutput }), [
            refused,
          ])
          .catch((e) => e),
      );
    };
    expect(await send(q.holding, q.sale!.received + 1n)).toEqual([PM_AMM_PROGRAM_ID.toBase58(), "slippageExceeded"]);
    // Read stale: one more of the smaller side redeems a pair more than it holds, which pm-AMM refuses; one more of the
    // larger side sells more than it holds, whose burn the token program refuses (TokenError::InsufficientFunds).
    const larger = q.plan.sold!.side;
    const smaller = larger === "yes" ? "no" : "yes";
    expect(await send({ ...q.holding, [smaller]: q.holding[smaller]! + 1n }, 0n)).toEqual([
      PM_AMM_PROGRAM_ID.toBase58(),
      "insufficientBalance",
    ]);
    expect(await send({ ...q.holding, [larger]: q.holding[larger]! + 1n }, 0n)).toEqual([
      TOKEN_PROGRAM_ID.toBase58(),
      1,
    ]);
    // A plan made for another holding than the one read is refused before anything is sent.
    expect(
      cashOutTransaction({
        signer: refused.publicKey,
        pmAmmMarket,
        holding: { ...q.holding, yes: q.holding.yes! + 1n },
        plan: q.plan,
        minOutput: 0n,
      }),
    ).rejects.toThrow("another holding");
    expect(await outcomeHolding(chain, pmAmmMarket, refused.publicKey)).toEqual(q.holding);
    expect(await collateral(refused.publicKey)).toBe(before);
    expect((await pool()).supplies).toEqual(q.supplies);
  });

  test("pm-AMM's limit covers its costly path with headroom, buying and cashing out: accrual, extreme prices, the last seconds", async () => {
    // The same second as the last trade: no accrual, the cheap path.
    const cheap = await buy(await player(USDC), "yes", USDC, moved);
    const bought: bigint[] = [];
    const sold: bigint[] = [];
    const holders: Keypair[] = [];
    const held = async (p: Keypair, side: Side) => (await outcomeHolding(chain, pmAmmMarket, p.publicKey))[side] ?? 0n;
    const biggest = async (side: Side) => {
      const sizes = await Promise.all(holders.map((p) => held(p, side)));
      return holders[sizes.indexOf(sizes.reduce((a, b) => (b > a ? b : a)))]!;
    };
    const other = (side: Side): Side => (side === "yes" ? "no" : "yes");
    /**
     * A buy of `amount` mUSDC by a new player; a hedge: the side's biggest holder buys `amount` mUSDC of the other side
     * too; or a cash-out by the side's biggest holder, of all it holds, or with its excess first cut to a tiny sale.
     */
    const trade = async (
      op: readonly ["buy" | "hedge", Side, bigint] | readonly ["exit", Side, "tiny" | "all"],
      at: number,
    ) => {
      const [kind, side] = op;
      if (kind === "buy") {
        const p = await player(op[2] * USDC);
        bought.push(await buy(p, side, op[2] * USDC, at));
        holders.push(p);
        return;
      }
      const p = await biggest(side);
      if (kind === "hedge") {
        await env.fund(p.publicKey, op[2] * USDC);
        bought.push(await buy(p, other(side), op[2] * USDC, at));
        return;
      }
      if (op[2] === "tiny") await burnDownTo(p, side, (await held(p, other(side))) + 1_000n);
      sold.push(await cashOut(p, at));
      holders.splice(holders.indexOf(p), 1);
    };
    let at = moved;
    for (const [op, wait] of [
      [["buy", "yes", 1n], 30],
      [["buy", "no", 10n], 60],
      [["exit", "no", "tiny"], 30],
      [["buy", "yes", 25n], 30],
      [["hedge", "yes", 5n], 30], // the biggest YES holder takes NO too
      [["exit", "yes", "all"], 30], // and cashes out both sides
      [["buy", "yes", 100n], 30],
      [["buy", "yes", 500n], 60], // the price pushed to its extreme
      [["hedge", "yes", 1n], 30],
      [["exit", "yes", "tiny"], 30], // a tiny sale there, after the pairs
      [["buy", "yes", 1n], 30],
      [["buy", "no", 1n], 60],
      [["buy", "no", 25n], 300],
      [["buy", "no", 500n], 60], // and to the other extreme
      [["exit", "no", "tiny"], 30],
      [["exit", "yes", "all"], 30], // the biggest YES holder exits at the other extreme
      [["buy", "yes", 1n], 30],
    ] as const) {
      at += wait;
      await trade(op, at);
    }
    // The last seconds of trading.
    await trade(["buy", "yes", 1n], windowStart - 6);
    await trade(["hedge", "yes", 1n], windowStart - 5);
    await trade(["exit", "yes", "tiny"], windowStart - 4);
    await trade(["buy", "no", 25n], windowStart - 2);
    await trade(["exit", "no", "all"], windowStart - 1);
    const most = (costs: bigint[]) => costs.reduce((a, b) => (b > a ? b : a));
    // The sweep measures the accrual path (a sweep without time passing measured ~200k and set a limit that refused
    // every real buy).
    expect([...bought, ...sold].every((c) => c > cheap)).toBe(true);
    expect(most(bought)).toBeGreaterThan(500_000n);
    expect(Number(most([...bought, ...sold, ...exitCosts])) * HEADROOM).toBeLessThanOrEqual(PM_AMM_COMPUTE_UNITS);
    // Trading closes at the window's start: pm-AMM refuses a sale from then on, so an exit with anything to sell.
    const late = await biggest("yes");
    chain.setTime(windowStart - 1);
    const planned = await planOf(late);
    chain.setTime(windowStart);
    expect(refusal(await sendCashOut(late, planned).catch((e) => e))).toEqual([
      PM_AMM_PROGRAM_ID.toBase58(),
      "marketExpired",
    ]);
    // Planned once trading is over, the rest is kept as closed: there is no cash-out to send.
    const closed = await planOf(late);
    expect([closed.plan.kept?.refusal, closed.plan.kept?.why, exits(closed.plan)]).toEqual([
      "marketExpired",
      "closed",
      false,
    ]);
    expect(cashOutTransaction({ signer: late.publicKey, pmAmmMarket, ...closed, minOutput: 0n })).rejects.toThrow(
      "nothing to cash out",
    );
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

  test("the rest a cash-out kept settles at the payout: collecting pays it if it won, and closes both accounts", async () => {
    const h = await outcomeHolding(chain, pmAmmMarket, dust.publicKey);
    const before = (await collateral(dust.publicKey))!;
    expect(await collect(dust)).toBeLessThanOrEqual(BigInt(COLLECT_COMPUTE_UNITS / HEADROOM));
    expect(await collateral(dust.publicKey)).toBe(before + h.yes!); // the market paid YES
    await closedWithRentBack(dust, 5); // two buys, the burn, the cash-out, the collect
  });

  test("nothing to collect without outcome accounts", async () => {
    expect(await collect(bystander)).toBeNull();
    expect(await collect(winner)).toBeNull();
  });
});

// The costliest path measured so far, on a market of its own: the trades the first sweep of this file ran (before
// cash-outs existed) replayed at the same times on a fresh market, a sale now a cash-out of exactly the tokens it sold
// (handed to a new wallet first when it sold part of a holding: the pool sees the same swap).
describe("a player's trades on the costliest path", async () => {
  const { chain, consumed, player, buy, cashOut, outcomeHoldingOf, pmAmmMarket, windowStart } =
    await marketWorld().then((w) => ({
      ...w,
      outcomeHoldingOf: (p: Keypair) => outcomeHolding(w.chain, w.pmAmmMarket, p.publicKey),
    }));
  /** Hands `amount` of `from`'s `side` to a new wallet, which cashes all of it out at `at`; its compute units. */
  const cashOutPart = async (from: Keypair, side: Side, amount: bigint, at: number) => {
    const to = await player(USDC);
    const f = outcomeTokenAccounts(pmAmmMarket, from.publicKey);
    const t = outcomeTokenAccounts(pmAmmMarket, to.publicKey);
    const [source, dest, mint] = side === "yes" ? [f.userYes, t.userYes, t.yesMint] : [f.userNo, t.userNo, t.noMint];
    await chain.send(
      [
        createAssociatedTokenAccountIdempotentInstruction(to.publicKey, dest, to.publicKey, mint),
        createTransferInstruction(source, dest, from.publicKey, amount),
      ],
      [to, from],
    );
    return cashOut(to, at);
  };
  const now = T0 + 300;
  const bought: bigint[] = [];
  const sold: bigint[] = [];
  /** The positions' trades (several in one second: no accrual), held to the headroom too. */
  const setup: bigint[] = [];

  test("the first sweep's positions", async () => {
    const [winner, loser, seller, oneAccount, allIn, early] = await Promise.all(
      [100n, 100n, 100n, 100n, 10n, 10n].map((usdc) => player(usdc * USDC)),
    );
    setup.push(await buy(winner!, "yes", USDC, T0 + 60));
    setup.push(await buy(winner!, "yes", 20n * USDC, T0 + 120));
    setup.push(await buy(loser!, "no", 30n * USDC, T0 + 180));
    setup.push(await buy(seller!, "yes", 10n * USDC, T0 + 240));
    setup.push(await buy(oneAccount!, "yes", 10n * USDC, now));
    setup.push(await buy(allIn!, "yes", 10n * USDC, now));
    setup.push(await cashOut(seller!, now));
    setup.push(await buy(early!, "yes", 10n * USDC, now));
    setup.push(await cashOutPart(early!, "yes", (await outcomeHoldingOf(early!)).yes! / 3n, now));
    setup.push(await cashOut(early!, now));
  });

  test("pm-AMM's limit covers it with headroom, buying and cashing out", async () => {
    const cheap = await buy(await player(USDC), "yes", USDC, now);
    const holders: Record<Side, Keypair[]> = { yes: [], no: [] };
    const held = async (p: Keypair, side: Side) => (await outcomeHoldingOf(p))[side]!;
    const trade = async (op: readonly ["buy", Side, bigint] | readonly ["sell", Side, "tiny" | "all"], at: number) => {
      const [kind, side] = op;
      if (kind === "buy") {
        const p = await player(op[2] * USDC);
        bought.push(await buy(p, side, op[2] * USDC, at));
        holders[side].push(p);
        return;
      }
      const sizes = await Promise.all(holders[side].map((p) => held(p, side)));
      const i = sizes.indexOf(sizes.reduce((a, b) => (b > a ? b : a)));
      if (op[2] === "tiny") sold.push(await cashOutPart(holders[side][i]!, side, 1_000n, at));
      else sold.push(await cashOut(holders[side].splice(i, 1)[0]!, at));
    };
    let at = now;
    for (const [op, wait] of [
      [["buy", "yes", 1n], 30],
      [["buy", "no", 10n], 60],
      [["sell", "no", "tiny"], 30],
      [["buy", "yes", 25n], 30],
      [["sell", "yes", "all"], 30],
      [["buy", "yes", 100n], 30],
      [["buy", "yes", 500n], 60], // the price pushed to its extreme
      [["sell", "yes", "tiny"], 30], // tiny trades there
      [["buy", "yes", 1n], 30],
      [["buy", "no", 1n], 60],
      [["buy", "no", 25n], 300],
      [["buy", "no", 500n], 60], // and to the other extreme
      [["sell", "no", "tiny"], 30],
      [["sell", "yes", "all"], 30], // the biggest YES holder cashes out at the other extreme
      [["buy", "yes", 1n], 30],
    ] as const) {
      at += wait;
      await trade(op, at);
    }
    // The last seconds of trading.
    await trade(["buy", "yes", 1n], windowStart - 5);
    await trade(["sell", "yes", "tiny"], windowStart - 4);
    await trade(["buy", "no", 25n], windowStart - 2);
    await trade(["sell", "no", "all"], windowStart - 1);
    const most = (costs: bigint[]) => costs.reduce((a, b) => (b > a ? b : a));
    expect([...bought, ...sold].every((c) => c >= cheap)).toBe(true);
    // The path the limit was set on: a buy at an extreme past 850k (measured 855,999), cash-outs past 640k (662,866).
    expect(most(bought)).toBeGreaterThan(850_000n);
    expect(most(sold)).toBeGreaterThan(640_000n);
    expect(Number(most([...setup, ...bought, ...sold])) * HEADROOM).toBeLessThanOrEqual(PM_AMM_COMPUTE_UNITS);
  });
});
