// A player's trades on one of our pm-AMM markets: the whole instruction list a wallet signs to buy a side, to sell it
// back (cash out) while trading is open, and to collect after resolution, so every client (the web app, scripts,
// tests) sends one composition whose compute limits are pinned by test/trade.test.ts (buys' and sales' accrual path, a
// 50 mUSDC market pushed to its extremes; every collect branch).
//
// Rent: each market has its own YES and NO mints, so a player's first buy creates two token accounts. Collecting closes
// both (pm-AMM's claim_winnings does it after burning both sides), and so does selling everything held, so the rent
// returns and a small amount of fee SOL keeps paying for market after market.

import {
  createAssociatedTokenAccountIdempotentInstruction,
  createCloseAccountInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { ComputeBudgetProgram, type PublicKey, type TransactionInstruction } from "@solana/web3.js";
import type { AccountReader } from "./chain";
import { outcomeTokenAccounts, pmAmmComputeLimit, pmAmmIx, type SwapDirection } from "./pm-amm";
import { COLLATERAL_MINT } from "./programs";
import { tokenBalance } from "./reads";

export type Side = "yes" | "no";

/** The swap that buys a side with collateral, and the one that sells it back. */
export const BUY_DIRECTION = { yes: "usdcToYes", no: "usdcToNo" } as const satisfies Record<Side, SwapDirection>;
export const SELL_DIRECTION = { yes: "yesToUsdc", no: "noToUsdc" } as const satisfies Record<Side, SwapDirection>;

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
 * Sells `amountIn` of `side` (base units) back to the pool for collateral while trading is open, refusing less than
 * `minOutput` (after the fee), from what `signer` holds of the market (`outcomeHolding`, read just before): pm-AMM's
 * compute limit (`PM_AMM_COMPUTE_UNITS`), any outcome account missing (pm-AMM requires both) and the signer's collateral
 * account, which receives the sale (both created idempotently), then the swap. Selling everything held (the whole of
 * `side`, nothing on the other) also closes both outcome accounts, so their rent comes back with the sale: a ticket
 * with nothing left is never collected, which is where a held ticket's rent returns. pm-AMM refuses a sale of more
 * than the account holds, and any sale once the market's trading has ended.
 */
export async function sellTransaction(a: {
  signer: PublicKey;
  pmAmmMarket: PublicKey;
  side: Side;
  amountIn: bigint;
  minOutput: bigint;
  holding: OutcomeHolding;
}): Promise<TransactionInstruction[]> {
  const t = outcomeTokenAccounts(a.pmAmmMarket, a.signer);
  const other: Side = a.side === "yes" ? "no" : "yes";
  const soldOut = a.amountIn === a.holding[a.side] && (a.holding[other] ?? 0n) === 0n;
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
    await pmAmmIx.swap({
      signer: a.signer,
      pmAmmMarket: a.pmAmmMarket,
      direction: SELL_DIRECTION[a.side],
      amountIn: a.amountIn,
      minOutput: a.minOutput,
    }),
    ...(soldOut
      ? [t.userYes, t.userNo].map((account) => createCloseAccountInstruction(account, a.signer, a.signer))
      : []),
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
