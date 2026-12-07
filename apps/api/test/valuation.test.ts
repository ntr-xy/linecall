// Quotes and the leaderboard against what the programs then do. A quote is pm-AMM's own maths on the reconciled
// state: executing the quoted swap at the same chain time receives exactly the quote. A wallet's unrealized profit is
// what exiting now returns: executing the exit (the player's cash-out) lands its collateral exactly on that figure; a
// liquidity position is worth what withdrawing it mints. Realized profit on a resolved market; house wallets unranked;
// a settled market's history is read less often, and completely.

import {
  cashOutTransaction,
  COLLATERAL_MINT,
  decodeLpPosition,
  exitOf,
  outcomeHolding,
  outcomeTokenAccounts,
  planExit,
  PM_AMM_PROGRAM_ID,
  pmAmmIx,
  pmAmmPda,
  tokenBalance,
  pmAmmComputeLimit,
} from "@parallax/chain";
import {
  createAssociatedTokenAccountIdempotentInstruction as ata,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { type Keypair, type PublicKey } from "@solana/web3.js";
import { expect, test } from "bun:test";
import { indexed } from "./harness";
import { swapIx, USDC, window, world, type World } from "./world";

const collateral = (k: Keypair) => getAssociatedTokenAddressSync(COLLATERAL_MINT, k.publicKey);
const balance = async (w: World, a: PublicKey) => (await tokenBalance(w.chain, a)) ?? 0n;

test("a quote is what the swap then does, to the base unit; refusals are the program's", async () => {
  const w = await world();
  const b = await w.round(window(6));
  const m = await w.market(b, 11n, 45n);
  const t = await w.trader([m.pmAmmMarket], 1_000n * USDC);
  const { userYes, userNo } = outcomeTokenAccounts(m.pmAmmMarket, t.publicKey);
  const ix = indexed(w, { clock: () => 0 });
  const cases: [string, bigint, PublicKey, PublicKey][] = [
    ["usdcToYes", 3n * USDC, collateral(t), userYes],
    ["usdcToNo", 7n * USDC + 1n, collateral(t), userNo],
    ["yesToUsdc", 1n * USDC, userYes, collateral(t)],
    ["noToYes", 2n * USDC, userNo, userYes],
    ["yesToNo", 500_000n, userYes, userNo],
    ["noToUsdc", 1n * USDC, userNo, collateral(t)],
  ];
  for (const [direction, amount, from, to] of cases) {
    w.chain.setTime((await w.chain.now()) + 97); // accrual between quotes
    await ix.indexer.sync();
    const q = await ix.request(`/v1/markets/${m.market.toBase58()}/quote?direction=${direction}&amount=${amount}`);
    expect(q.status).toBe(200);
    const [fromBefore, toBefore] = [await balance(w, from), await balance(w, to)];
    await w.send(
      [
        await swapIx({
          signer: t.publicKey,
          pmAmmMarket: m.pmAmmMarket,
          direction: direction as never,
          amountIn: amount,
        }),
      ],
      [t],
    );
    expect([direction, fromBefore - (await balance(w, from)), (await balance(w, to)) - toBefore]).toEqual([
      direction,
      amount,
      BigInt(q.body.received),
    ]);
  }
  await ix.indexer.sync();
  const market = (await ix.request(`/v1/markets/${m.market.toBase58()}`)).body;
  expect(market.pmAmm.priceBps).toBeGreaterThan(0);
  const refused = async (query: string) => (await ix.request(`/v1/markets/${m.market.toBase58()}/quote?${query}`)).body;
  expect(await refused("direction=usdcToYes&amount=0")).toMatchObject({ refusal: "invalidBudget" });
  expect(await refused("direction=usdcToYes&amount=1000000&minOutput=999999999")).toMatchObject({
    refusal: "slippageExceeded",
  });
  expect((await ix.request(`/v1/markets/${m.market.toBase58()}/quote?direction=up&amount=1`)).status).toBe(400);
  expect(
    (await ix.request(`/v1/markets/${m.market.toBase58()}/quote?direction=usdcToYes&amount=18446744073709551616`))
      .status,
  ).toBe(400);
  expect((await ix.request(`/v1/markets/${b.toBase58()}/quote?direction=usdcToYes&amount=1`)).status).toBe(404);
  w.chain.setTime(window(6) + 1);
  await ix.indexer.sync();
  expect(await refused("direction=usdcToYes&amount=1000000")).toMatchObject({ refusal: "marketExpired" });
  expect((await ix.request(`/v1/markets/${m.market.toBase58()}`)).body.pmAmm.priceBps).toBeNull();
}, 120_000);

test("unrealized profit is what exiting now returns; liquidity is worth what withdrawing it mints", async () => {
  const w = await world();
  const b = await w.round(window(6));
  const m = await w.market(b, 11n, 45n);
  const [a, d] = [await w.trader([m.pmAmmMarket]), await w.trader([m.pmAmmMarket])];
  await w.swap(a, m.pmAmmMarket, "usdcToYes", 4n * USDC);
  await w.swap(a, m.pmAmmMarket, "usdcToNo", USDC); // some pairs, more YES
  await w.swap(d, m.pmAmmMarket, "usdcToNo", 2n * USDC);
  w.chain.setTime((await w.chain.now()) + 300);
  const ix = indexed(w, { clock: () => 0 });
  await ix.indexer.sync();
  const wallet = (await ix.request(`/v1/wallets/${a.publicKey.toBase58()}`)).body;
  const [row] = wallet.markets;
  expect(row).toMatchObject({ resolved: false, lp: null, collateral: (-5n * USDC).toString() });
  // Exit now, as a player's cash-out does (trade.ts, one transaction): redeem the pairs, sell the rest, close both
  // accounts; the collateral back plus what was paid is the unrealized profit.
  const { userYes, userNo } = outcomeTokenAccounts(m.pmAmmMarket, a.publicKey);
  const [yes, no] = [await balance(w, userYes), await balance(w, userNo)];
  const start = await balance(w, collateral(a));
  const holding = await outcomeHolding(w.chain, m.pmAmmMarket, a.publicKey);
  // Planned as the web's deck plans it: the rest quoted by this API (on the market before the redemption).
  const exit = exitOf(yes, no);
  const q = await ix.request(
    `/v1/markets/${m.market.toBase58()}/quote?direction=${exit.rest!.direction}&amount=${exit.rest!.amount}`,
  );
  const plan = planExit(exit, { received: BigInt(q.body.received) });
  expect(plan.returns - 5n * USDC).toBe(BigInt(row.profit));
  const ixs = await cashOutTransaction({
    signer: a.publicKey,
    pmAmmMarket: m.pmAmmMarket,
    holding,
    plan,
    minOutput: plan.sold!.received,
  });
  expect(ixs.filter((i) => i.programId.equals(PM_AMM_PROGRAM_ID))).toHaveLength(2); // redeem_pair, then the swap
  await w.chain.send(ixs, [a]);
  expect(await w.chain.accounts([userYes, userNo])).toEqual([null, null]);
  expect((await balance(w, collateral(a))) - start - 5n * USDC).toBe(BigInt(row.profit));
  expect(wallet.unrealized).toBe(row.profit);
  // What it bought of each side stays known once its tokens are gone (the side a collected ticket was on).
  expect(row.bought).toEqual({ yes: yes.toString(), no: no.toString() });
  await ix.indexer.sync();
  const [exited] = (await ix.request(`/v1/wallets/${a.publicKey.toBase58()}`)).body.markets;
  expect([exited.yes, exited.no, exited.bought]).toEqual(["0", "0", row.bought]);
  // Its exit (a pair redemption, then a sale) is what it sold: every token it bought, none claimed.
  expect(exited.sold).toEqual(row.bought);

  // The admin's liquidity: what withdrawing all of it mints now, at the state the index read.
  const ix2 = indexed(w, { clock: () => 0, houseWallets: [w.admin.publicKey.toBase58()] });
  await ix2.indexer.sync();
  const lp = (await ix2.request(`/v1/wallets/${w.admin.publicKey.toBase58()}`)).body;
  expect(lp.house).toBe(true);
  const position = pmAmmPda.lpPosition(m.pmAmmMarket, w.admin.publicKey);
  const shares = decodeLpPosition((await w.chain.accounts([position]))[0]!).shares;
  const o = outcomeTokenAccounts(m.pmAmmMarket, w.admin.publicKey);
  await w.chain.send(
    [
      ata(w.admin.publicKey, o.userYes, w.admin.publicKey, o.yesMint),
      ata(w.admin.publicKey, o.userNo, w.admin.publicKey, o.noMint),
      pmAmmComputeLimit(),
      await pmAmmIx.withdrawLiquidity({ signer: w.admin.publicKey, pmAmmMarket: m.pmAmmMarket, shares }),
    ],
    [w.admin],
  );
  expect([await balance(w, o.userYes), await balance(w, o.userNo)]).toEqual([
    BigInt(lp.markets[0].lp.yes),
    BigInt(lp.markets[0].lp.no),
  ]);
  // The house is not ranked; d, a NO holder on an open market, is.
  const board = (await ix2.request("/v1/leaderboard")).body.leaderboard;
  expect(board.map((e: { wallet: string }) => e.wallet).sort()).toEqual(
    [a.publicKey.toBase58(), d.publicKey.toBase58()].sort(),
  );
}, 120_000);

test("realized profit on a resolved market, ranked; a settled market is read less often, and completely", async () => {
  const w = await world();
  const b = await w.round(window(6));
  const m = await w.market(b, 11n, 45n);
  const [yes, no] = [await w.trader([m.pmAmmMarket]), await w.trader([m.pmAmmMarket])];
  await w.swap(yes, m.pmAmmMarket, "usdcToYes", 3n * USDC);
  await w.swap(no, m.pmAmmMarket, "usdcToNo", 2n * USDC);
  await w.settle(b, 57n);
  await w.resolve(m);
  let local = 1_000;
  const ix = indexed(w, { clock: () => local, settledPollSecs: 600, houseWallets: [w.admin.publicKey.toBase58()] });
  await ix.indexer.sync();
  const minted = await balance(w, outcomeTokenAccounts(m.pmAmmMarket, yes.publicKey).userYes);
  const board = (await ix.request("/v1/leaderboard")).body.leaderboard;
  expect(board).toEqual([
    {
      rank: 1,
      wallet: yes.publicKey.toBase58(),
      initials: null,
      profit: (minted - 3n * USDC).toString(),
      realized: (minted - 3n * USDC).toString(),
      unrealized: "0",
      markets: 1,
    },
    {
      rank: 2,
      wallet: no.publicKey.toBase58(),
      initials: null,
      profit: (-2n * USDC).toString(),
      realized: (-2n * USDC).toString(),
      unrealized: "0",
      markets: 1,
    },
  ]);
  // A claim on the resolved market waits for the settled poll, then is read.
  const claim = await w.claim(yes, m.pmAmmMarket);
  const has = () => ix.db.query("SELECT COUNT(*) AS n FROM pm_flows WHERE signature = ?").get(claim);
  local += 60;
  await ix.indexer.sync();
  expect(has()).toEqual({ n: 0 });
  local += 600;
  await ix.indexer.sync();
  expect(has()).toEqual({ n: 1 });
  // Claiming changes nothing about the profit.
  local += 60; // past the leaderboard's cache
  expect((await ix.request("/v1/leaderboard")).body.leaderboard[0].profit).toBe((minted - 3n * USDC).toString());
}, 120_000);
