// The deck's cash-out plan: the exit's split, its rest answered by the API's quote (pm-AMM's maths on the indexed
// market), planned by @parallax/chain's one rule (`planExit`), as valuation.ts values the ticket.
//
// The API quotes the rest on the market before the pairs are redeemed, where valuation.ts quotes it after. They agree:
// a sale's `received` does not read the supplies, only pm-AMM's vault guards do, and the redemption lowers the vault
// and both supplies by the pairs alike, so the vault still covers the rest's side and so the rest's output.
import { planExit, type Exit, type ExitPlan, type SaleAnswer } from "@parallax/chain/directions";
import { ApiError } from "../api/source";
import type { Quote } from "../api/types";

/**
 * A quote query as it stands (react-query's `status`, `data`, `error`). A refetch that fails keeps the last `data`,
 * so only `status` says which of the two is the latest answer.
 */
export type QuoteState = { status: "pending" | "error" | "success"; data: Quote | undefined; error: unknown };

/**
 * pm-AMM's latest answer for a rest: what its sale receives, or its refusal (the API's 422, naming pm-AMM's error);
 * undefined while there is none (quoting, or the latest quote failed for another reason).
 */
export function latestAnswer(q: QuoteState): SaleAnswer | undefined {
  if (q.status === "success" && q.data !== undefined) return { received: BigInt(q.data.received) };
  if (q.status === "error" && q.error instanceof ApiError && q.error.status === 422 && q.error.code !== undefined)
    return { refused: q.error.code };
  return undefined;
}

/** How cashing out `exit` goes on its rest's latest quote (`planExit`); null until that answer is known. */
export function planFromQuote(exit: Exit, q: QuoteState): ExitPlan | null {
  if (exit.rest === null) return planExit(exit, null);
  const answer = latestAnswer(q);
  return answer === undefined ? null : planExit(exit, answer);
}
