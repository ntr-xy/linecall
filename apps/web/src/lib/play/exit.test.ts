import { exitOf, exits } from "@parallax/chain/directions";
import { describe, expect, test } from "bun:test";
import { ApiError } from "../api/source";
import type { Quote } from "../api/types";
import { planFromQuote, type QuoteState } from "./exit";

const quote = (received: bigint) => ({ received: String(received) }) as Quote;
const refused = (refusal: string) => new ApiError(422, `pm-AMM would refuse this swap: ${refusal}`, refusal);
const exit = exitOf(7n, 3n); // 3 pairs, a rest of 4 YES

describe("the deck's cash-out plan", () => {
  test("a rest quoted is sold at its quote", () => {
    const plan = planFromQuote(exit, { status: "success", data: quote(2n), error: null })!;
    expect([plan.sold?.received, plan.kept, plan.returns]).toEqual([2n, null, 5n]);
  });

  test("a refusal after an earlier quote wins: the stale quote is not planned as a sale", () => {
    // react-query keeps the last data when a refetch fails: the status says the refusal is the latest answer.
    const q: QuoteState = { status: "error", data: quote(2n), error: refused("insufficientOutput") };
    const plan = planFromQuote(exit, q)!;
    expect([plan.sold, plan.kept?.why, plan.returns, exits(plan)]).toEqual([null, "dust", 3n, true]);
  });

  test("a refusal says why the rest is kept, and trading over leaves no cash-out", () => {
    const why = (refusal: string) =>
      planFromQuote(exit, { status: "error", data: undefined, error: refused(refusal) })!;
    expect(why("insufficientVault").kept?.why).toBe("unsellable");
    expect(why("insufficientLiquidity").kept?.why).toBe("unsellable");
    expect([why("marketExpired").kept?.why, exits(why("marketExpired"))]).toEqual(["closed", false]);
  });

  test("no plan while quoting, or when the latest quote failed for another reason than pm-AMM", () => {
    expect(planFromQuote(exit, { status: "pending", data: undefined, error: null })).toBeNull();
    expect(
      planFromQuote(exit, { status: "error", data: quote(2n), error: new ApiError(503, "index behind") }),
    ).toBeNull();
    expect(planFromQuote(exit, { status: "error", data: quote(2n), error: new TypeError("fetch failed") })).toBeNull();
  });

  test("equal sides need no quote: the pairs alone", () => {
    const plan = planFromQuote(exitOf(3n, 3n), { status: "pending", data: undefined, error: null })!;
    expect([plan.pairs, plan.sold, plan.kept, plan.returns]).toEqual([3n, null, null, 3n]);
  });
});
