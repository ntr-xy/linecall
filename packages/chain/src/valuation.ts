// What a wallet's holding on one of our markets is worth, in profit: the rule the API's leaderboard and wallets serve
// (product/api DESIGN.md §4) and the web's simulation models, in one place so they cannot drift.
//
//   - resolved: collateral plus the winning side's tokens, one unit each; a negative token net (tokens disposed of
//     that the ledger never saw acquired, a transfer in, say) is valued at the worse outcome, so gifts never show a gain;
//   - unresolved, trading open: what exiting now returns (`planExit`: pairs redeemed one for one, the rest sold in one
//     swap at pm-AMM's exact quote; a rest pm-AMM would refuse is kept, and returns nothing now);
//   - unresolved past the market's end (or with a negative net): the worse outcome.
//
// The cash-out a player sends (trade.ts `cashOutTransaction`) is that same exit, so what it returns is what the
// player's ticket is worth now.
import {
  exitOf,
  exits,
  keptWhy,
  planExit,
  type Exit,
  type ExitPlan,
  type KeptWhy,
  type Rest,
  type SaleAnswer,
} from "./directions";
import { PmAmmMathError, quoteSwap, type PmAmmSupplies, type SwapQuote } from "./pm-amm-math";
import type { PmAmmMarket } from "./pm-amm";

export { exitOf, exits, keptWhy, planExit, type Exit, type ExitPlan, type KeptWhy, type Rest, type SaleAnswer };

/** A wallet's net flows on one market, base units. */
export type Holding = { collateral: bigint; yes: bigint; no: bigint };

/** The holding's value if the market resolves `side`. */
export const valueIf = (h: Holding, side: "yes" | "no"): bigint => h.collateral + (side === "yes" ? h.yes : h.no);

/** The holding's value under the outcome worse for it. */
export const worseValue = (h: Holding): bigint => {
  const yes = valueIf(h, "yes");
  const no = valueIf(h, "no");
  return yes < no ? yes : no;
};

/** Profit of a holding on a market resolved `winner`. */
export function resolvedProfit(h: Holding, winner: "yes" | "no"): bigint {
  return h.yes >= 0n && h.no >= 0n ? valueIf(h, winner) : worseValue(h);
}

/**
 * pm-AMM's exact quote of selling an exit's rest at chain time `now`, on the market as its pair redemption leaves it
 * (redeem_pair burns the pairs from both mints and pays them out of the vault, and leaves the reserves alone). Throws
 * PmAmmMathError where pm-AMM would refuse the sale. `exit` must have a rest.
 */
export function quoteExitSale(market: PmAmmMarket, supplies: PmAmmSupplies, now: bigint, exit: Exit): SwapQuote {
  if (exit.rest === null) throw new RangeError("an exit with no rest has nothing to quote");
  const afterRedeem: PmAmmSupplies = {
    yesSupply: supplies.yesSupply - exit.pairs,
    noSupply: supplies.noSupply - exit.pairs,
    vault: supplies.vault - exit.pairs,
  };
  return quoteSwap(market, afterRedeem, now, exit.rest.direction, exit.rest.amount);
}

/** pm-AMM's answer for an exit's rest (`quoteExitSale`): what its sale receives, or the error pm-AMM refuses it with. */
export function answerExitSale(market: PmAmmMarket, supplies: PmAmmSupplies, now: bigint, exit: Exit): SaleAnswer {
  try {
    return { received: quoteExitSale(market, supplies, now, exit).received };
  } catch (e) {
    if (e instanceof PmAmmMathError) return { refused: e.error };
    throw e;
  }
}

/** How exiting `yes` and `no` goes now (`planExit`, with pm-AMM's answer for the rest on this market state). */
export function planExitNow(
  market: PmAmmMarket,
  supplies: PmAmmSupplies,
  now: bigint,
  yes: bigint,
  no: bigint,
): ExitPlan {
  const exit = exitOf(yes, no);
  return planExit(exit, exit.rest === null ? null : answerExitSale(market, supplies, now, exit));
}

/** Profit of a holding on an unresolved market (`supplies` its outcome supplies and vault) at chain time `now`. */
export function openProfit(h: Holding, market: PmAmmMarket, supplies: PmAmmSupplies, now: bigint): bigint {
  if (h.yes < 0n || h.no < 0n || now >= market.endTs) return worseValue(h);
  return h.collateral + planExitNow(market, supplies, now, h.yes, h.no).returns;
}
