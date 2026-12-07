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

/** What is left of a holding once its pairs are out: the larger side's excess. */
export type Rest = { side: Side; direction: (typeof SELL_DIRECTION)[Side]; amount: bigint };

/**
 * Exiting a holding of YES and NO tokens, while its market trades: every pair (one YES and one NO) redeemed for one
 * collateral unit (pm-AMM's redeem_pair: no fee, no price, the reserves untouched), and the larger side's excess, the
 * `rest` (null with equal sides, or none at all), for the pool. `yes` and `no` are the holding it splits.
 */
export type Exit = { yes: bigint; no: bigint; pairs: bigint; rest: Rest | null };

/**
 * The one split of an exit (token amounts in base units, never negative): the cash-out transaction (trade.ts), what
 * an exit is worth (valuation.ts) and the screens that quote it all take it from here.
 */
export function exitOf(yes: bigint, no: bigint): Exit {
  if (yes < 0n || no < 0n) throw new RangeError(`no exit from a negative holding (yes ${yes}, no ${no})`);
  const pairs = yes < no ? yes : no;
  const side: Side = yes > no ? "yes" : "no";
  const amount = (side === "yes" ? yes : no) - pairs;
  return { yes, no, pairs, rest: amount === 0n ? null : { side, direction: SELL_DIRECTION[side], amount } };
}

/** pm-AMM's answer to selling an exit's rest: what the sale receives (after its fee), or the error its maths refuses it
 *  with (its IDL name: `insufficientOutput`, `marketExpired`, ...). */
export type SaleAnswer = { received: bigint } | { refused: string };

/**
 * Why a rest pm-AMM refuses to buy is kept, from its refusal: `dust`, too little to pay anything (insufficientOutput;
 * invalidBudget, nothing left to swap after the fee); `closed`, the market no longer trades (marketExpired,
 * marketAlreadyResolved), so there is no exit now at all; `unsellable`, anything else its maths refuses now (the pool's
 * liquidity or vault can't take it: insufficientLiquidity, insufficientVault, ...), which a later quote may not.
 */
export type KeptWhy = "dust" | "closed" | "unsellable";
export function keptWhy(refusal: string): KeptWhy {
  if (refusal === "insufficientOutput" || refusal === "invalidBudget") return "dust";
  if (refusal === "marketExpired" || refusal === "marketAlreadyResolved") return "closed";
  return "unsellable";
}

/**
 * An exit as it goes, given pm-AMM's answer for its rest: the rest is `sold` when pm-AMM takes it, and `kept` when its
 * maths refuses it, with the refusal and why (`keptWhy`): the holding keeps it on its ticket, which settles at the
 * payout (its accounts stay open). `returns` is what the exit pays now, in collateral base units: the pairs, one unit
 * each, and what the sale receives (a kept rest returns nothing now).
 */
export type ExitPlan = Exit & {
  sold: (Rest & { received: bigint }) | null;
  kept: (Rest & { refusal: string; why: KeptWhy }) | null;
  returns: bigint;
};

/**
 * The one rule of what an exit does and returns: the cash-out transaction follows it, valuation.ts values an open
 * holding by it, and the screens quote with it. `answer` is pm-AMM's for the exit's rest (null without one).
 */
export function planExit(exit: Exit, answer: SaleAnswer | null): ExitPlan {
  if ((exit.rest === null) !== (answer === null))
    throw new RangeError(exit.rest === null ? "an exit with no rest has no sale to answer" : "the rest is unanswered");
  const rest = exit.rest;
  if (rest === null || answer === null) return { ...exit, sold: null, kept: null, returns: exit.pairs };
  if ("refused" in answer)
    return {
      ...exit,
      sold: null,
      kept: { ...rest, refusal: answer.refused, why: keptWhy(answer.refused) },
      returns: exit.pairs,
    };
  return { ...exit, sold: { ...rest, received: answer.received }, kept: null, returns: exit.pairs + answer.received };
}

/**
 * Whether there is a cash-out to send now: pairs to redeem or a rest pm-AMM takes, on a market that still trades (a
 * rest refused because trading is over means no exit now: the ticket waits for its payout).
 */
/** A plan that exits now: a closed market's rest never is one, so what it keeps is dust or unsellable for now. */
export type LiveExitPlan = ExitPlan & { kept: (Rest & { refusal: string; why: Exclude<KeptWhy, "closed"> }) | null };
export const exits = (plan: ExitPlan): plan is LiveExitPlan =>
  plan.kept?.why !== "closed" && (plan.pairs > 0n || plan.sold !== null);
