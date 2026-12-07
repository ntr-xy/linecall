// A player's trades on one of our pm-AMM markets: the whole instruction list a wallet signs to buy a side and to collect
// after resolution, so every client (the web app, scripts, tests) sends one composition whose compute limits are
// measured (test/trade.test.ts) rather than guessed.
//
// Rent: each market has its own YES and NO mints, so a player's first buy creates two token accounts. Collecting closes
// both (pm-AMM's claim_winnings does it after burning both sides), so the rent returns and a small amount of fee SOL
// keeps paying for market after market.

import { createAssociatedTokenAccountIdempotentInstruction, createCloseAccountInstruction } from "@solana/spl-token";
import { ComputeBudgetProgram, type PublicKey, type TransactionInstruction } from "@solana/web3.js";
import type { AccountReader } from "./chain";
import { outcomeTokenAccounts, pmAmmIx } from "./pm-amm";
import { tokenBalance } from "./reads";

export type Side = "yes" | "no";

/**
 * Compute-unit limit of `buyTransaction`: the most a buy consumed across test/trade.test.ts's sweep of sizes, sides
 * and prices (pm-AMM's swap math iterates, so its cost varies): 217 914 against the pinned binary, plus headroom.
 */
export const BUY_COMPUTE_UNITS = 300_000;
/** Compute-unit limit of `collectTransaction`, measured the same way (at most 33 381). */
export const COLLECT_COMPUTE_UNITS = 60_000;

/**
 * Buys `side` with `amountIn` collateral (base units) from `signer`'s associated collateral account, refusing fewer than
 * `minOutput` tokens: the compute limit, the signer's YES and NO accounts (pm-AMM requires both; created idempotently,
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
    ComputeBudgetProgram.setComputeUnitLimit({ units: BUY_COMPUTE_UNITS }),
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
 * per token, burns both sides and closes both accounts (rent to the signer); it needs both accounts, so a missing one
 * is created first (its rent comes straight back). Holding none (sold out): claim_winnings refuses an empty claim, so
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
    await pmAmmIx.claimWinnings({ signer: a.signer, pmAmmMarket: a.pmAmmMarket }),
  ];
}
