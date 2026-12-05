// The adapter builders: accounts in the IDL's order at the addresses the adapter constrains them to, and arguments
// that decode back through the adapter's own coder.

import { BorshInstructionCoder } from "@anchor-lang/core";
import { ComputeBudgetInstruction, ComputeBudgetProgram, Keypair, PublicKey } from "@solana/web3.js";
import { expect, test } from "bun:test";
import {
  COLLATERAL_MINT,
  OPEN_MARKET_COMPUTE_UNITS,
  openMarketTransaction,
  oraclePda,
  pmAmmPda,
  pmammIx,
  pmammPda,
  pmammProgram,
  PMAMM_PROGRAM_ID,
} from "../src";

const accountNames = (ix: string) =>
  pmammProgram.idl.instructions.find((i) => i.name === ix)!.accounts.map((a) => a.name);

test("open_market: the round and feed accounts, pm-AMM's PDAs for the market id, and (market_id, threshold)", async () => {
  const feed = oraclePda.feed("tokyo-yasukuni");
  const round = oraclePda.round(feed, 1_796_461_200n);
  const payer = Keypair.generate().publicKey;
  const ix = await pmammIx.openMarket({ payer, marketId: 42n, feed, round, threshold: 35n });
  expect(ix.programId.equals(PMAMM_PROGRAM_ID)).toBe(true);
  const keys = Object.fromEntries(accountNames("openMarket").map((n, i) => [n, ix.keys[i]!.pubkey.toBase58()]));
  const market = pmAmmPda.market(42n);
  expect(keys).toMatchObject({
    payer: payer.toBase58(),
    authority: pmammPda.authority().toBase58(),
    feed: feed.toBase58(),
    round: round.toBase58(),
    market: pmammPda.market(market).toBase58(),
    pmAmmMarket: market.toBase58(),
    collateralMint: COLLATERAL_MINT.toBase58(),
    yesMetadata: pmAmmPda.metadata(pmAmmPda.yesMint(market)).toBase58(),
  });
  const decoded = new BorshInstructionCoder(pmammProgram.idl).decode(ix.data)!;
  expect(decoded.name).toBe("openMarket");
  const data = decoded.data as { marketId: { toString(): string }; threshold: { toString(): string } };
  expect([data.marketId.toString(), data.threshold.toString()]).toEqual(["42", "35"]);
});

test("resolve follows the round at the market's window; sweep_fees pays the oracle's reward vault", async () => {
  const feed = oraclePda.feed("tokyo-yasukuni");
  const market = new PublicKey(new Uint8Array(32).fill(3));
  const pmAmmMarket = new PublicKey(new Uint8Array(32).fill(4));
  const resolve = await pmammIx.resolve({ market, feed, windowStart: 1_796_461_800n, pmAmmMarket });
  const keys = Object.fromEntries(accountNames("resolve").map((n, i) => [n, resolve.keys[i]!.pubkey.toBase58()]));
  expect(keys.round).toBe(oraclePda.round(feed, 1_796_461_800n).toBase58());
  expect(keys.market).toBe(market.toBase58());

  const sweep = await pmammIx.sweepFees({ feeAccount: pmAmmMarket });
  const sweepKeys = Object.fromEntries(accountNames("sweepFees").map((n, i) => [n, sweep.keys[i]!.pubkey.toBase58()]));
  expect(sweepKeys.destination).toBe(oraclePda.rewardVault(COLLATERAL_MINT).toBase58());
});

test("a market opens in a transaction of its own requesting exactly the adapter's compute limit", async () => {
  const feed = oraclePda.feed("tokyo-yasukuni");
  const a = {
    payer: Keypair.generate().publicKey,
    marketId: 42n,
    feed,
    round: oraclePda.round(feed, 0n),
    threshold: 35n,
  };
  const [limit, open, ...rest] = await openMarketTransaction(a);
  expect(rest).toEqual([]);
  expect(limit!.programId.equals(ComputeBudgetProgram.programId)).toBe(true);
  expect(ComputeBudgetInstruction.decodeSetComputeUnitLimit(limit!).units).toBe(OPEN_MARKET_COMPUTE_UNITS);
  expect(open).toEqual(await pmammIx.openMarket(a));
});
