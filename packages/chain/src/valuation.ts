// What a wallet's holding on one of our markets is worth, in profit: the rule the API's leaderboard and wallets serve
// (apps/api DESIGN.md §4) and the web's simulation models, in one place so they cannot drift.
//
//   - resolved: collateral plus the winning side's tokens, one unit each; a negative token net (tokens disposed of
//     that the ledger never saw acquired, a transfer in, say) is valued at the worse outcome, so gifts never show a gain;
//   - unresolved, trading open: what exiting now returns (pairs redeemed one for one, the rest sold in one swap at
//     pm-AMM's exact quote; a sale pm-AMM would refuse returns nothing);
//   - unresolved past the market's end (or with a negative net): the worse outcome.
import { PmAmmMathError, quoteSwap, type PmAmmSupplies } from "./pm-amm-math";
import type { PmAmmMarket } from "./pm-amm";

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

/** Profit of a holding on an unresolved market (`supplies` its outcome supplies and vault) at chain time `now`. */
export function openProfit(h: Holding, market: PmAmmMarket, supplies: PmAmmSupplies, now: bigint): bigint {
  if (h.yes < 0n || h.no < 0n || now >= market.endTs) return worseValue(h);
  const pairs = h.yes < h.no ? h.yes : h.no;
  const [direction, rest] =
    h.yes > h.no ? (["yesToUsdc", h.yes - pairs] as const) : (["noToUsdc", h.no - pairs] as const);
  if (rest === 0n) return h.collateral + pairs;
  const afterRedeem: PmAmmSupplies = {
    yesSupply: supplies.yesSupply - pairs,
    noSupply: supplies.noSupply - pairs,
    vault: supplies.vault - pairs,
  };
  let sold = 0n;
  try {
    sold = quoteSwap(market, afterRedeem, now, direction, rest).received;
  } catch (e) {
    // pm-AMM would refuse the sale (its maths says so): exiting returns the pairs only.
    if (!(e instanceof PmAmmMathError)) throw e;
  }
  return h.collateral + pairs + sold;
}
