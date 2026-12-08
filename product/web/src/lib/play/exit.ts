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
 * A quote query as it stands (react-query's `status`, `data`, `error`), and when its latest answer arrived
 * (`updatedAt`, epoch ms). A refetch that fails keeps the last `data`, so only `status` says which of the two is the
 * latest answer.
 */
export type QuoteState = {
  status: "pending" | "error" | "success";
  data: Quote | undefined;
  error: unknown;
  updatedAt: number;
};

/**
 * How old a quote may be and still be shown or traded on: three missed polls (queries.ts polls quotes every 4 s, and
 * the change stream refetches them on every trade). A tab whose polling stalled (a hidden or throttled tab, a network
 * that drops) shows "quoting" rather than a price from before other trades moved it.
 */
export const QUOTE_MAX_AGE_MS = 12_000;

/** A react-query result as a QuoteState: its latest answer's time is the later of its data's and its error's. */
export const quoteState = (r: {
  status: QuoteState["status"];
  data: Quote | undefined;
  error: unknown;
  dataUpdatedAt: number;
  errorUpdatedAt: number;
}): QuoteState => ({
  status: r.status,
  data: r.data,
  error: r.error,
  updatedAt: Math.max(r.dataUpdatedAt, r.errorUpdatedAt),
});

/** Whether the query's latest answer, whatever it is, is recent enough to act on at `nowMs`: the one age rule. */
const answeredRecently = (q: QuoteState, nowMs: number): boolean => nowMs - q.updatedAt <= QUOTE_MAX_AGE_MS;

/** The quote to show and trade on: the latest answer, if it is a quote and at most QUOTE_MAX_AGE_MS old at `nowMs`. */
export function currentQuote(q: QuoteState, nowMs: number): Quote | undefined {
  return q.status === "success" && answeredRecently(q, nowMs) ? q.data : undefined;
}

/**
 * pm-AMM's latest answer for a rest, if at most QUOTE_MAX_AGE_MS old at `nowMs`: what its sale receives, or its
 * refusal (the API's 422, naming pm-AMM's error); undefined while there is none (quoting, the latest quote failed for
 * another reason, or it is too old).
 */
export function latestAnswer(q: QuoteState, nowMs: number): SaleAnswer | undefined {
  if (!answeredRecently(q, nowMs)) return undefined;
  const quote = currentQuote(q, nowMs);
  if (quote !== undefined) return { received: BigInt(quote.received) };
  if (q.status === "error" && q.error instanceof ApiError && q.error.status === 422 && q.error.code !== undefined)
    return { refused: q.error.code };
  return undefined;
}

/** How cashing out `exit` goes on its rest's latest quote (`planExit`); null until a current answer is known. */
export function planFromQuote(exit: Exit, q: QuoteState, nowMs: number): ExitPlan | null {
  if (exit.rest === null) return planExit(exit, null);
  const answer = latestAnswer(q, nowMs);
  return answer === undefined ? null : planExit(exit, answer);
}
