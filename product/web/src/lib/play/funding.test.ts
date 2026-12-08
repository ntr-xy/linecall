import { describe, expect, test } from "bun:test";
import {
  dripAnswer,
  proofFailure,
  PROOF_BACKOFF_SECS,
  provenToken,
  SignInUnproven,
  UNPROVEN_BACKOFF_SECS,
  type DripAnswer,
} from "./funding";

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
      "You still have mUSDC: trade it first.",
      "stillPlaying",
    ]);
    const soon = refusal(dripAnswer(429, { code: "continueTooSoon" }, 5_400, 1_000));
    expect(soon.retry).toEqual({ kind: "at", at: 6_400 });
    expect(soon.message).toBe("Out of coins for this wallet. Next continue in 1:30:00.");
  });

  test("the drip funds only a signed-in player's own wallet: each refusal says why; an unconfirmed sign-in retries", () => {
    for (const [status, code, message] of [
      [403, "notYourWallet", "The drip only funds the wallet your sign-in created."],
      [409, "playerHasWallet", "Your play money already went to your other wallet."],
      [409, "walletTaken", "This wallet's play money belongs to another player."],
    ] as const) {
      const r = refusal(dripAnswer(status, { code }, null));
      expect([r.code, r.message, r.retry]).toEqual([code, message, { kind: "never" }]);
    }
    const unconfirmed = refusal(dripAnswer(401, { code: "signInRequired" }, null));
    expect([unconfirmed.message, unconfirmed.retry]).toEqual([
      "Couldn't confirm your sign-in. Try again, or sign out and back in.",
      { kind: "now" },
    ]);
    const down = refusal(dripAnswer(503, { code: "identityUnavailable" }, 10, 1_000));
    expect([down.message, down.retry]).toEqual([
      "Couldn't check your sign-in just now. Try again in a moment.",
      { kind: "at", at: 1_010 },
    ]);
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

describe("proofFailure", () => {
  test("Privy's rate limit waits before the next ask, however Privy says it", () => {
    const limited = [
      Object.assign(new Error("Too many requests. Please wait to try again."), { status: 429 }),
      Object.assign(new Error("x"), { code: "too_many_requests" }),
      new Error("Too many requests. Please wait a moment and try again."),
    ];
    for (const e of limited)
      expect(proofFailure(e, 1_000).retry).toEqual({ kind: "at", at: 1_000 + PROOF_BACKOFF_SECS });
  });
  test("a sign-in Privy gives no identity token for waits for the operator, never asking the drip", () => {
    expect(provenToken("eyJ.token")).toBe("eyJ.token");
    for (const none of [null, undefined, ""]) expect(() => provenToken(none)).toThrow(SignInUnproven);
    const e = proofFailure(new SignInUnproven(), 1_000);
    expect(e.retry).toEqual({ kind: "at", at: 1_000 + UNPROVEN_BACKOFF_SECS });
    expect(e.message).not.toContain("sign out");
  });
  test("any other failure to prove the sign-in may be retried at once", () => {
    for (const e of [new Error("network down"), "nope", null])
      expect(proofFailure(e, 1_000).retry).toEqual({ kind: "now" });
  });
});
