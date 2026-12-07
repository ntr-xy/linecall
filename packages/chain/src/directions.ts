// pm-AMM's swap directions, the ones a player's buy and sale use, and how a player's whole exit splits into a pair
// redemption and a sale: plain data with no imports, so a browser screen that only needs to name a direction or split
// an exit (to quote it) can take this module alone (`@parallax/chain/directions`) instead of the package's whole
// entry, which brings Anchor and web3.js with it.

/** pm-AMM `SwapDirection`, as Anchor names its variants (IDL order). */
export const SWAP_DIRECTIONS = ["usdcToYes", "usdcToNo", "yesToUsdc", "noToUsdc", "yesToNo", "noToYes"] as const;
export type SwapDirection = (typeof SWAP_DIRECTIONS)[number];

export type Side = "yes" | "no";

/** The swap that buys a side with collateral, and the one that sells it back. */
export const BUY_DIRECTION = { yes: "usdcToYes", no: "usdcToNo" } as const satisfies Record<Side, SwapDirection>;
export const SELL_DIRECTION = { yes: "yesToUsdc", no: "noToUsdc" } as const satisfies Record<Side, SwapDirection>;

/**
 * Exiting a holding of YES and NO tokens whole, while its market trades: every pair (one YES and one NO) redeemed for
 * one collateral unit (pm-AMM's redeem_pair: no fee, no price, the reserves untouched), then the larger side's excess,
 * if any, sold to the pool in one swap. `sale` is null when nothing is left to sell (equal sides, or none at all).
 */
export type Exit = {
  pairs: bigint;
  sale: { side: Side; direction: (typeof SELL_DIRECTION)[Side]; amount: bigint } | null;
};

/**
 * The one split of an exit (token amounts in base units, never negative): the cash-out transaction (trade.ts), what
 * an exit is worth (valuation.ts) and the screens that quote it all take it from here.
 */
export function exitOf(yes: bigint, no: bigint): Exit {
  if (yes < 0n || no < 0n) throw new RangeError(`no exit from a negative holding (yes ${yes}, no ${no})`);
  const pairs = yes < no ? yes : no;
  const side: Side = yes > no ? "yes" : "no";
  const amount = (side === "yes" ? yes : no) - pairs;
  return { pairs, sale: amount === 0n ? null : { side, direction: SELL_DIRECTION[side], amount } };
}

/**
 * What an exit returns, in collateral base units: its pairs, one unit each, plus what its sale receives (pm-AMM's swap
 * output less its fee; 0 when there is no sale).
 */
export function exitReturn(exit: Exit, saleReceived: bigint): bigint {
  if (exit.sale === null && saleReceived !== 0n) throw new RangeError("an exit with no sale receives nothing from one");
  return exit.pairs + saleReceived;
}
