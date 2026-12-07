// A player's buy, sell and collect transactions (trade.ts) against the adapter's SBF build and the pinned pm-AMM binary,
// on a market seeded like the keeper's (50 mUSDC): buys and sales within pm-AMM's limit with headroom on its costly path
// (time passing between trades, so each accrues; prices pushed to the extremes; the last seconds of trading), a buy
// creates both outcome accounts, a sale pays pm-AMM's quote and selling out closes them, and every way of holding a
// resolved market collects to closed accounts with the rent back.

import { commitment, Reveal } from "@parallax/core";
import {
  createAssociatedTokenAccountIdempotentInstruction,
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
  COLLATERAL_MINT,
  COLLECT_COMPUTE_UNITS,
  collectTransaction,
  commitsOfRound,
  decodePmAmmMarket,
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
  quoteSwap,
  sellTransaction,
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
  /** Sells at chain time `at` (unix s), from what the player holds then; the compute units it consumed. */
  const sell = async (p: Keypair, side: Side, amountIn: bigint, at: number, minOutput = 1n) => {
    chain.setTime(at);
    const holding = await outcomeHolding(chain, pmAmmMarket, p.publicKey);
    const ixs = await sellTransaction({ signer: p.publicKey, pmAmmMarket, side, amountIn, minOutput, holding });
    return consumed(await chain.send(ixs, [p]));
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
  const cashOut = await player(10n * USDC);
  const fee = 5_000;
  const startLamports = new Map<string, number>();
  for (const p of [winner, loser, seller, oneAccount, cashOut])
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

  // The cash-out player's sales, in the same second as the last trade (the sweep below starts from it).
  const now = T0 + 300;

  test("a sale lands within pm-AMM's limit and pays the quote, within the slippage it allowed", async () => {
    // All in, then the emptied collateral account closed: the sale creates the account it pays into.
    await buy(cashOut, "yes", 10n * USDC, now);
    const cashOutCollateral = getAssociatedTokenAddressSync(COLLATERAL_MINT, cashOut.publicKey);
    await chain.send(
      [createCloseAccountInstruction(cashOutCollateral, cashOut.publicKey, cashOut.publicKey)],
      [cashOut],
    );
    const held = (await outcomeHolding(chain, pmAmmMarket, cashOut.publicKey)).yes!;
    const amount = held / 3n;
    const q = await quote("yesToUsdc", amount);
    const ixs = await sellTransaction({
      signer: cashOut.publicKey,
      pmAmmMarket,
      side: "yes",
      amountIn: amount,
      minOutput: (q.received * 99n) / 100n,
      holding: await outcomeHolding(chain, pmAmmMarket, cashOut.publicKey),
    });
    expect(ComputeBudgetInstruction.decodeSetComputeUnitLimit(ixs[0]!).units).toBe(PM_AMM_COMPUTE_UNITS);
    expect(consumed(await chain.send(ixs, [cashOut]))).toBeLessThanOrEqual(BigInt(PM_AMM_COMPUTE_UNITS));
    expect(q.received > 0n && q.received < amount).toBe(true); // a YES share sells for under 1 mUSDC, less the fee
    expect(await collateral(cashOut.publicKey)).toBe(q.received);
    expect((await pool()).supplies).toEqual(q.supplies); // the sold YES burned, the payout out of the vault
    // Part of the side sold: the ticket still holds the rest, so its accounts stay open.
    expect(await outcomeHolding(chain, pmAmmMarket, cashOut.publicKey)).toEqual({ yes: held - amount, no: 0n });
  });

  test("a sale of more than the player holds is refused, and so is one that would pay less than its minimum", async () => {
    const held = (await outcomeHolding(chain, pmAmmMarket, cashOut.publicKey)).yes!;
    // pm-AMM burns what is sold: the token program refuses the burn (TokenError::InsufficientFunds).
    expect(refusal(await sell(cashOut, "yes", held + 1n, now).catch((e) => e))).toEqual([
      TOKEN_PROGRAM_ID.toBase58(),
      1,
    ]);
    const q = await quote("yesToUsdc", held);
    expect(refusal(await sell(cashOut, "yes", held, now, q.received + 1n).catch((e) => e))).toEqual([
      PM_AMM_PROGRAM_ID.toBase58(),
      "slippageExceeded",
    ]);
    expect((await outcomeHolding(chain, pmAmmMarket, cashOut.publicKey)).yes).toBe(held);
  });

  test("selling everything closes both outcome accounts, so their rent comes back with the sale", async () => {
    const held = (await outcomeHolding(chain, pmAmmMarket, cashOut.publicKey)).yes!;
    const q = await quote("yesToUsdc", held);
    const before = (await collateral(cashOut.publicKey))!;
    await sell(cashOut, "yes", held, now, q.received);
    expect(await collateral(cashOut.publicKey)).toBe(before + q.received);
    const t = outcomeTokenAccounts(pmAmmMarket, cashOut.publicKey);
    expect(await chain.accounts([t.userYes, t.userNo])).toEqual([null, null]);
    // buy, close, sell, the two refused sales (fees are paid on failure too), sell out; the collateral account's rent
    // came back when it closed and went into it again when the sale recreated it
    expect(await lamports(cashOut.publicKey)).toBe(startLamports.get(cashOut.publicKey.toBase58())! - 6 * fee);
    // A ticket with nothing left has nothing to collect.
    expect(await collect(cashOut)).toBeNull();
  });

  test("pm-AMM's limit covers its costly path with headroom, buying and selling: accrual, extreme prices, the last seconds", async () => {
    // The same second as the last trade: no accrual, the cheap path.
    const cheap = await buy(await player(USDC), "yes", USDC, now);
    const bought: bigint[] = [];
    const sold: bigint[] = [];
    const holders: Record<Side, Keypair[]> = { yes: [], no: [] };
    const held = async (p: Keypair, side: Side) => (await outcomeHolding(chain, pmAmmMarket, p.publicKey))[side]!;
    /** A buy of `amount` mUSDC by a new player, or a sale by the side's biggest holder: a tiny one, or all it holds. */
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
      sold.push(await sell(holders[side][i]!, side, op[2] === "tiny" ? 1_000n : sizes[i]!, at));
      if (op[2] === "all") holders[side].splice(i, 1);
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
      [["sell", "yes", "all"], 30], // the biggest YES holder sells out at the other extreme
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
    // The sweep measures the accrual path (a sweep without time passing measured ~200k and set a limit that refused
    // every real buy).
    expect([...bought, ...sold].every((c) => c > cheap)).toBe(true);
    expect(most(bought)).toBeGreaterThan(500_000n);
    expect(Number(most([...bought, ...sold])) * HEADROOM).toBeLessThanOrEqual(PM_AMM_COMPUTE_UNITS);
    // Trading closes at the window's start: pm-AMM refuses a sale from then on.
    const late = holders.yes[0]!;
    expect(refusal(await sell(late, "yes", await held(late, "yes"), windowStart).catch((e) => e))).toEqual([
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
