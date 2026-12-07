// A player's trades on one of our pm-AMM markets: the whole instruction list a wallet signs to buy a side, to cash
// its whole position out while trading is open (pairs redeemed, the rest sold back), and to collect after resolution,
// so every client (the web app, scripts, tests) sends one composition whose compute limits are pinned by
// test/trade.test.ts (buys' and cash-outs' accrual path, a 50 mUSDC market pushed to its extremes; every collect
// branch).
//
// Rent: each market has its own YES and NO mints, so a player's first buy creates two token accounts. Collecting closes
// both (pm-AMM's claim_winnings does it after burning both sides), and so does cashing out, so the rent returns and a
// small amount of fee SOL keeps paying for market after market.

import {
  createAssociatedTokenAccountIdempotentInstruction,
  createCloseAccountInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { ComputeBudgetProgram, type PublicKey, type TransactionInstruction } from "@solana/web3.js";
import type { AccountReader } from "./chain";
import { outcomeTokenAccounts, pmAmmComputeLimit, pmAmmIx } from "./pm-amm";
import { COLLATERAL_MINT } from "./programs";
import { tokenBalance } from "./reads";
import { BUY_DIRECTION, exitOf, SELL_DIRECTION, type Side } from "./directions";

export { BUY_DIRECTION, SELL_DIRECTION, type Side };

/**
 * Compute-unit limit of `collectTransaction`: claim_winnings does no accrual and no curve maths, so its cost is
 * bounded; test/trade.test.ts pins every branch (with every account to recreate) with 1.25x headroom under it.
 */
export const COLLECT_COMPUTE_UNITS = 100_000;

/**
 * Buys `side` with `amountIn` collateral (base units) from `signer`'s associated collateral account, refusing fewer than
 * `minOutput` tokens: pm-AMM's compute limit (`PM_AMM_COMPUTE_UNITS`), the signer's YES and NO accounts (pm-AMM requires both; created idempotently,
 * so only a first buy pays their rent), then the swap. The swap's creator-fee account is the adapter authority's, which
 * the keeper creates with a deployment's first market.
 */
export async function buyTransaction(a: {
  signer: PublicKey;
  pmAmmMarket: PublicKey;
  side: Side;
  amountIn: bigint;
  minOutput: bigint;
}): Promise<TransactionInstruction[]> {
  const t = outcomeTokenAccounts(a.pmAmmMarket, a.signer);
  return [
    pmAmmComputeLimit(),
    createAssociatedTokenAccountIdempotentInstruction(a.signer, t.userYes, a.signer, t.yesMint),
    createAssociatedTokenAccountIdempotentInstruction(a.signer, t.userNo, a.signer, t.noMint),
    await pmAmmIx.swap({
      signer: a.signer,
      pmAmmMarket: a.pmAmmMarket,
      direction: BUY_DIRECTION[a.side],
      amountIn: a.amountIn,
      minOutput: a.minOutput,
    }),
  ];
}

/** What an owner holds of a market's outcome tokens: each token account's balance, null where it does not exist. */
export type OutcomeHolding = { yes: bigint | null; no: bigint | null };

export async function outcomeHolding(
  chain: AccountReader,
  pmAmmMarket: PublicKey,
  owner: PublicKey,
): Promise<OutcomeHolding> {
  const t = outcomeTokenAccounts(pmAmmMarket, owner);
  const [yes, no] = await Promise.all([tokenBalance(chain, t.userYes), tokenBalance(chain, t.userNo)]);
  return { yes, no };
}

/**
 * Cashes out `signer`'s whole position in a market while its trading is open, from what it holds (`outcomeHolding`,
 * read just before), in one transaction: pm-AMM's compute limit (`PM_AMM_COMPUTE_UNITS`); any outcome account missing
 * (pm-AMM requires both) and the signer's collateral account, which receives everything (all created idempotently);
 * every pair redeemed for one collateral unit each (redeem_pair; equal sides need nothing more); the larger side's
 * excess sold to the pool, refusing less than `minOutput` (after the fee; unused when there is no excess); then both
 * outcome accounts, now empty, closed, so their rent comes back with the exit: a ticket with nothing left is never
 * collected, which is where a held ticket's rent returns. The split is `exitOf`, the one valuation.ts quotes
 * (`quoteExitSale`). pm-AMM refuses a sale once the market's trading has ended, and either step of a holding that
 * changed since it was read (a redemption or sale of more than the account holds); nothing held is refused here.
 */
export async function cashOutTransaction(a: {
  signer: PublicKey;
  pmAmmMarket: PublicKey;
  holding: OutcomeHolding;
  minOutput: bigint;
}): Promise<TransactionInstruction[]> {
  const exit = exitOf(a.holding.yes ?? 0n, a.holding.no ?? 0n);
  if (exit.pairs === 0n && exit.sale === null) throw new Error("nothing to cash out: the position holds no tokens");
  const t = outcomeTokenAccounts(a.pmAmmMarket, a.signer);
  return [
    pmAmmComputeLimit(),
    ...(a.holding.yes === null
      ? [createAssociatedTokenAccountIdempotentInstruction(a.signer, t.userYes, a.signer, t.yesMint)]
      : []),
    ...(a.holding.no === null
      ? [createAssociatedTokenAccountIdempotentInstruction(a.signer, t.userNo, a.signer, t.noMint)]
      : []),
    createAssociatedTokenAccountIdempotentInstruction(
      a.signer,
      getAssociatedTokenAddressSync(COLLATERAL_MINT, a.signer),
      a.signer,
      COLLATERAL_MINT,
    ),
    ...(exit.pairs > 0n
      ? [await pmAmmIx.redeemPair({ signer: a.signer, pmAmmMarket: a.pmAmmMarket, amount: exit.pairs })]
      : []),
    ...(exit.sale !== null
      ? [
          await pmAmmIx.swap({
            signer: a.signer,
            pmAmmMarket: a.pmAmmMarket,
            direction: exit.sale.direction,
            amountIn: exit.sale.amount,
            minOutput: a.minOutput,
          }),
        ]
      : []),
    ...[t.userYes, t.userNo].map((account) => createCloseAccountInstruction(account, a.signer, a.signer)),
  ];
}

/**
 * Collects on a resolved market, from what `signer` holds of it (`outcomeHolding`); null when there is nothing to
 * collect (no token accounts). Holding any tokens: pm-AMM's claim_winnings pays the winning side one collateral unit
 * per token, burns both sides and closes both accounts (rent to the signer); it needs both accounts and the signer's
 * collateral account, so missing ones are created first (idempotently; the outcome accounts' rent comes straight back). Holding none (sold out): claim_winnings refuses an empty claim, so
 * the empty accounts are only closed.
 */
export async function collectTransaction(a: {
  signer: PublicKey;
  pmAmmMarket: PublicKey;
  holding: OutcomeHolding;
}): Promise<TransactionInstruction[] | null> {
  const { yes, no } = a.holding;
  if (yes === null && no === null) return null;
  const t = outcomeTokenAccounts(a.pmAmmMarket, a.signer);
  const limit = ComputeBudgetProgram.setComputeUnitLimit({ units: COLLECT_COMPUTE_UNITS });
  if ((yes ?? 0n) === 0n && (no ?? 0n) === 0n)
    return [
      limit,
      ...[yes === null ? null : t.userYes, no === null ? null : t.userNo]
        .filter((account): account is PublicKey => account !== null)
        .map((account) => createCloseAccountInstruction(account, a.signer, a.signer)),
    ];
  return [
    limit,
    ...(yes === null
      ? [createAssociatedTokenAccountIdempotentInstruction(a.signer, t.userYes, a.signer, t.yesMint)]
      : []),
    ...(no === null ? [createAssociatedTokenAccountIdempotentInstruction(a.signer, t.userNo, a.signer, t.noMint)] : []),
    createAssociatedTokenAccountIdempotentInstruction(
      a.signer,
      getAssociatedTokenAddressSync(COLLATERAL_MINT, a.signer),
      a.signer,
      COLLATERAL_MINT,
    ),
    await pmAmmIx.claimWinnings({ signer: a.signer, pmAmmMarket: a.pmAmmMarket }),
  ];
}
