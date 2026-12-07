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
  exitOf,
  exitReturn,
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
  quoteExitSale,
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
  /** Cashes `p` out at chain time `at` (unix s), from what it holds then; the compute units it consumed. */
  const cashOut = async (p: Keypair, at: number, minOutput = 1n) => {
    chain.setTime(at);
    const holding = await outcomeHolding(chain, pmAmmMarket, p.publicKey);
    const ixs = await cashOutTransaction({ signer: p.publicKey, pmAmmMarket, holding, minOutput });
    return consumed(await chain.send(ixs, [p]));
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
  const fee = 5_000;
  const startLamports = new Map<string, number>();
  for (const p of [winner, loser, seller, oneAccount, oneSide, even, moreYes, moreNo, refused])
    startLamports.set(p.publicKey.toBase58(), await lamports(p.publicKey));
  /** Both outcome accounts closed, so the player's SOL is what it started with less the fees it paid. */
  const closedWithRentBack = async (p: Keypair, transactions: number) => {
    const t = outcomeTokenAccounts(pmAmmMarket, p.publicKey);
    expect(await chain.accounts([t.userYes, t.userNo])).toEqual([null, null]);
    expect(await lamports(p.publicKey)).toBe(startLamports.get(p.publicKey.toBase58())! - transactions * fee);
  };
  /** The compute units of each cash-out case below, held to the sweep's headroom too. */
  const exits: bigint[] = [];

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
   * What exiting `p`'s holding returns now by valuation.ts (the split, its sale's quote, the total), with the market as
   * it stands; the API's valuation of the holding (openProfit) is that total.
   */
  const exitQuote = async (p: Keypair) => {
    const holding = await outcomeHolding(chain, pmAmmMarket, p.publicKey);
    const [yes, no] = [holding.yes ?? 0n, holding.no ?? 0n];
    const exit = exitOf(yes, no);
    const { market, supplies } = await pool();
    const at = BigInt(await chain.now());
    const sale = exit.sale === null ? null : quoteExitSale(market, supplies, at, exit);
    const total = exitReturn(exit, sale?.received ?? 0n);
    expect(openProfit({ collateral: 0n, yes, no }, market, supplies, at)).toBe(total);
    return { holding, exit, sale, total, market, supplies };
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
    expect(q.exit).toEqual({ pairs: 0n, sale: { side: "yes", direction: "yesToUsdc", amount: q.holding.yes! } });
    const ixs = await cashOutTransaction({
      signer: oneSide.publicKey,
      pmAmmMarket,
      holding: q.holding,
      minOutput: q.sale!.received,
    });
    expect(ComputeBudgetInstruction.decodeSetComputeUnitLimit(ixs[0]!).units).toBe(PM_AMM_COMPUTE_UNITS);
    exits.push(consumed(await chain.send(ixs, [oneSide])));
    expect(q.total > 0n && q.total < q.holding.yes!).toBe(true); // a YES share sells for under 1 mUSDC, less the fee
    expect(await collateral(oneSide.publicKey)).toBe(q.total);
    expect((await pool()).supplies).toEqual(q.sale!.supplies); // the sold YES burned, the payout out of the vault
    // The buy, the closes, the cash-out: every account's rent came back (the collateral account's went into it again).
    await closedWithRentBack(oneSide, 3);
    // A ticket with nothing left has nothing to collect, and nothing to cash out.
    expect(await collect(oneSide)).toBeNull();
    for (const holding of [
      { yes: null, no: null },
      { yes: 0n, no: 0n },
    ])
      expect(cashOutTransaction({ signer: oneSide.publicKey, pmAmmMarket, holding, minOutput: 0n })).rejects.toThrow(
        "nothing to cash out",
      );
  });

  test("equal sides are redeemed one for one: no swap, no fee, the price untouched", async () => {
    await buy(even, "yes", 4n * USDC, now);
    await buy(even, "no", 4n * USDC, now);
    const h = await outcomeHolding(chain, pmAmmMarket, even.publicKey);
    await burnDownTo(even, h.yes! > h.no! ? "yes" : "no", h.yes! < h.no! ? h.yes! : h.no!);
    const q = await exitQuote(even);
    expect(q.exit).toEqual({ pairs: q.holding.yes!, sale: null });
    const before = (await collateral(even.publicKey))!;
    const ixs = await cashOutTransaction({ signer: even.publicKey, pmAmmMarket, holding: q.holding, minOutput: 0n });
    expect(ixs.filter((ix) => ix.programId.equals(PM_AMM_PROGRAM_ID))).toHaveLength(1); // redeem_pair alone
    exits.push(consumed(await chain.send(ixs, [even])));
    expect(await collateral(even.publicKey)).toBe(before + q.exit.pairs);
    const after = await pool();
    expect([after.market.reserveYes, after.market.reserveNo]).toEqual([q.market.reserveYes, q.market.reserveNo]);
    expect(after.supplies).toEqual({
      yesSupply: q.supplies.yesSupply - q.exit.pairs,
      noSupply: q.supplies.noSupply - q.exit.pairs,
      vault: q.supplies.vault - q.exit.pairs,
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
      minOutput: q.sale!.received,
    });
    expect(ixs.filter((ix) => ix.programId.equals(PM_AMM_PROGRAM_ID))).toHaveLength(2); // redeem_pair, then the swap
    exits.push(consumed(await chain.send(ixs, [p])));
    expect(await collateral(p.publicKey)).toBe(before + q.total);
    expect((await pool()).supplies).toEqual(q.sale!.supplies);
    return q;
  };

  test("unequal sides: the pairs redeemed and the larger side's excess sold, for exactly the exit's quote", async () => {
    await buy(moreYes, "yes", 8n * USDC, now);
    await buy(moreYes, "no", 3n * USDC, now);
    const q = await cashOutAtQuote(moreYes);
    expect(q.exit.pairs > 0n && q.exit.sale!.side === "yes").toBe(true);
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
    expect(q.exit.pairs > 0n && q.exit.sale!.side === "no").toBe(true);
    await closedWithRentBack(moreNo, 3);
  });

  test("an exit refused for its minimum, or for a holding read stale, leaves everything as it was: the redemption too", async () => {
    await buy(refused, "yes", 4n * USDC, moved);
    await buy(refused, "no", 2n * USDC, moved);
    const q = await exitQuote(refused);
    const before = await collateral(refused.publicKey);
    const send = async (holding: typeof q.holding, minOutput: bigint) =>
      refusal(
        await chain
          .send(await cashOutTransaction({ signer: refused.publicKey, pmAmmMarket, holding, minOutput }), [refused])
          .catch((e) => e),
      );
    expect(await send(q.holding, q.sale!.received + 1n)).toEqual([PM_AMM_PROGRAM_ID.toBase58(), "slippageExceeded"]);
    // Read stale: one more of the smaller side redeems a pair more than it holds, which pm-AMM refuses; one more of the
    // larger side sells more than it holds, whose burn the token program refuses (TokenError::InsufficientFunds).
    const larger = q.exit.sale!.side;
    const smaller = larger === "yes" ? "no" : "yes";
    expect(await send({ ...q.holding, [smaller]: q.holding[smaller]! + 1n }, 0n)).toEqual([
      PM_AMM_PROGRAM_ID.toBase58(),
      "insufficientBalance",
    ]);
    expect(await send({ ...q.holding, [larger]: q.holding[larger]! + 1n }, 0n)).toEqual([
      TOKEN_PROGRAM_ID.toBase58(),
      1,
    ]);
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
    expect(Number(most([...bought, ...sold, ...exits])) * HEADROOM).toBeLessThanOrEqual(PM_AMM_COMPUTE_UNITS);
    // Trading closes at the window's start: pm-AMM refuses a sale from then on, so an exit with anything to sell.
    const late = await biggest("yes");
    expect(refusal(await cashOut(late, windowStart).catch((e) => e))).toEqual([
      PM_AMM_PROGRAM_ID.toBase58(),
      "marketExpired",
    ]);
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

  test("nothing to collect without outcome accounts", async () => {
    expect(await collect(bystander)).toBeNull();
    expect(await collect(winner)).toBeNull();
  });
});
