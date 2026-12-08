import { exitOf, exits } from "@parallax/chain/directions";
import { describe, expect, test } from "bun:test";
import { ApiError } from "../api/source";
import type { Quote } from "../api/types";
import { currentQuote, planFromQuote, QUOTE_MAX_AGE_MS, quoteState, type QuoteState } from "./exit";

const quote = (received: bigint) => ({ received: String(received) }) as Quote;
const refused = (refusal: string) => new ApiError(422, `pm-AMM would refuse this swap: ${refusal}`, refusal);
const exit = exitOf(7n, 3n); // 3 pairs, a rest of 4 YES
const NOW = 1_000_000; // every answer below arrived at NOW unless a test says otherwise

describe("the deck's cash-out plan", () => {
  test("a rest quoted is sold at its quote", () => {
    const plan = planFromQuote(exit, { status: "success", data: quote(2n), error: null, updatedAt: NOW }, NOW)!;
    expect([plan.sold?.received, plan.kept, plan.returns]).toEqual([2n, null, 5n]);
  });

  test("a refusal after an earlier quote wins: the stale quote is not planned as a sale", () => {
    // react-query keeps the last data when a refetch fails: the status says the refusal is the latest answer.
    const q: QuoteState = { status: "error", data: quote(2n), error: refused("insufficientOutput"), updatedAt: NOW };
    const plan = planFromQuote(exit, q, NOW)!;
    expect([plan.sold, plan.kept?.why, plan.returns, exits(plan)]).toEqual([null, "dust", 3n, true]);
  });

  test("a refusal says why the rest is kept, and trading over leaves no cash-out", () => {
    const why = (refusal: string) =>
      planFromQuote(exit, { status: "error", data: undefined, error: refused(refusal), updatedAt: NOW }, NOW)!;
    expect(why("insufficientVault").kept?.why).toBe("unsellable");
    expect(why("insufficientLiquidity").kept?.why).toBe("unsellable");
    expect([why("marketExpired").kept?.why, exits(why("marketExpired"))]).toEqual(["closed", false]);
  });

  test("no plan while quoting, or when the latest quote failed for another reason than pm-AMM", () => {
    expect(planFromQuote(exit, { status: "pending", data: undefined, error: null, updatedAt: NOW }, NOW)).toBeNull();
    expect(
      planFromQuote(
        exit,
        { status: "error", data: quote(2n), error: new ApiError(503, "index behind"), updatedAt: NOW },
        NOW,
      ),
    ).toBeNull();
    expect(
      planFromQuote(
        exit,
        { status: "error", data: quote(2n), error: new TypeError("fetch failed"), updatedAt: NOW },
        NOW,
      ),
    ).toBeNull();
  });

  test("equal sides need no quote: the pairs alone", () => {
    const plan = planFromQuote(
      exitOf(3n, 3n),
      { status: "pending", data: undefined, error: null, updatedAt: NOW },
      NOW,
    )!;
    expect([plan.pairs, plan.sold, plan.kept, plan.returns]).toEqual([3n, null, null, 3n]);
  });

  test("an answer older than QUOTE_MAX_AGE_MS is no answer: a stalled tab plans nothing rather than an old price", () => {
    const at = (age: number): QuoteState => ({ status: "success", data: quote(2n), error: null, updatedAt: NOW - age });
    expect(planFromQuote(exit, at(QUOTE_MAX_AGE_MS), NOW)?.returns).toBe(5n);
    expect(planFromQuote(exit, at(QUOTE_MAX_AGE_MS + 1), NOW)).toBeNull();
    const oldRefusal: QuoteState = {
      status: "error",
      data: undefined,
      error: refused("insufficientOutput"),
      updatedAt: 0,
    };
    expect(planFromQuote(exit, oldRefusal, NOW)).toBeNull();
  });
});

describe("the quote the deck shows and trades on", () => {
  const at = (status: QuoteState["status"], age: number, error: unknown = null): QuoteState => ({
    status,
    data: quote(2n),
    error,
    updatedAt: NOW - age,
  });

  test("a quote is current up to QUOTE_MAX_AGE_MS old, then none: a stalled tab shows no old price", () => {
    expect(currentQuote(at("success", 0), NOW)?.received).toBe("2");
    expect(currentQuote(at("success", QUOTE_MAX_AGE_MS), NOW)?.received).toBe("2");
    expect(currentQuote(at("success", QUOTE_MAX_AGE_MS + 1), NOW)).toBeUndefined();
  });

  test("a failed refetch keeps react-query's older data, which is not current", () => {
    expect(currentQuote(at("error", 0, new TypeError("fetch failed")), NOW)).toBeUndefined();
  });

  test("the latest answer's time is the later of its data's and its error's", () => {
    // A refusal arrives with no data: its age is the error's, or a refused rest would never count as answered.
    const refusal = quoteState({
      status: "error",
      data: undefined,
      error: refused("insufficientOutput"),
      dataUpdatedAt: 0,
      errorUpdatedAt: NOW,
    });
    expect(refusal.updatedAt).toBe(NOW);
    expect(planFromQuote(exit, refusal, NOW)?.kept?.why).toBe("dust");
    const ok = quoteState({ status: "success", data: quote(2n), error: null, dataUpdatedAt: NOW, errorUpdatedAt: 5 });
    expect(ok.updatedAt).toBe(NOW);
  });
});
