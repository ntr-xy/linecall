import { describe, expect, test } from "bun:test";
import { dripAnswer, type DripAnswer } from "./funding";

const refusal = (a: DripAnswer) => {
  if (a.kind !== "refused") throw new Error("expected a refusal");
  return a.error;
};

describe("dripAnswer", () => {
  test("sent, confirmed or in flight", () => {
    expect(dripAnswer(200, { status: "confirmed" }, null)).toEqual({ kind: "sent", pending: false });
    expect(dripAnswer(202, { status: "pending" }, null)).toEqual({ kind: "sent", pending: true });
    // Another request's send for this wallet is in flight: wait for it like our own.
    expect(dripAnswer(409, { code: "dripInProgress" }, null)).toEqual({ kind: "sent", pending: true });
  });

  test("a funded wallet with play money left gets no continue; one that lost it continues when the API says", () => {
    const playing = refusal(dripAnswer(409, { code: "stillPlaying" }, null));
    expect([playing.retry, playing.message, playing.code]).toEqual([
      { kind: "never" },
      "You still have play money: play it out first.",
      "stillPlaying",
    ]);
    const soon = refusal(dripAnswer(429, { code: "continueTooSoon" }, 5_400, 1_000));
    expect(soon.retry).toEqual({ kind: "at", at: 6_400 });
    expect(soon.message).toBe("Out of coins for this wallet. Next continue in 1:30:00.");
  });

  test("limits retry when the API says, or after a sensible wait", () => {
    expect(refusal(dripAnswer(429, { code: "clientLimit" }, 1_200, 1_000)).retry).toEqual({ kind: "at", at: 2_200 });
    expect(refusal(dripAnswer(503, { code: "poolLow" }, null, 1_000)).retry).toEqual({ kind: "at", at: 1_900 });
  });

  test("a failed send can be retried at once", () => {
    const e = refusal(dripAnswer(502, { code: "dripFailed", error: "expired" }, null));
    expect(e.retry).toEqual({ kind: "now" });
    expect(e.code).toBe("dripFailed");
  });

  test("an unknown answer is reported as received", () => {
    expect(refusal(dripAnswer(500, { error: "internal error" }, null)).message).toBe(
      "The coin box answered 500: internal error.",
    );
  });
});
