// A player's trades on one of our pm-AMM markets: the whole instruction list a wallet signs to buy a side and to collect
// after resolution, so every client (the web app, scripts, tests) sends one composition whose compute limits are
// pinned by test/trade.test.ts (a buy's accrual path, a 50 mUSDC market pushed to its extremes; every collect branch).
//
// Rent: each market has its own YES and NO mints, so a player's first buy creates two token accounts. Collecting closes
// both (pm-AMM's claim_winnings does it after burning both sides), so the rent returns and a small amount of fee SOL
// keeps paying for market after market.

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

export type Side = "yes" | "no";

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
      direction: a.side === "yes" ? "usdcToYes" : "usdcToNo",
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
