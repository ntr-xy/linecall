// Funding a play wallet: the API's drip sends a fresh wallet fee SOL and a play stake of mUSDC in one transaction, and
// a funded wallet that lost its stake a continue every 6 h (product/api DESIGN.md §7). Its answers, said to the player:
// what went wrong, in the cabinet's words, and when asking again can work (now, at a time the API names, or never for
// this wallet as it stands).
import { countdown } from "../game/time";

/** When a failed funding may be retried. */
export type Retry = { kind: "now" } | { kind: "at"; at: number } | { kind: "never" };

export class FundingError extends Error {
  override name = "FundingError";
  constructor(
    message: string,
    readonly retry: Retry,
    /** The API's refusal code, when it gave one. */
    readonly code?: string,
  ) {
    super(message);
  }
}

/** What the drip said: sent (confirmed, or in flight: watch the balance), or refused. */
export type DripAnswer = { kind: "sent"; pending: boolean } | { kind: "refused"; error: FundingError };

const now = () => Math.floor(Date.now() / 1000);

/**
 * Reads one drip answer. `retryAfter` is the Retry-After header in seconds (null when absent); `clock` is unix seconds.
 * Codes are the API's DripCode (product/api/src/drip.ts).
 */
export function dripAnswer(
  status: number,
  body: { error?: string; code?: string; status?: string } | null,
  retryAfter: number | null,
  clock: number = now(),
): DripAnswer {
  if (status === 200 || status === 202) return { kind: "sent", pending: status === 202 || body?.status === "pending" };
  const code = body?.code;
  if (code === "dripInProgress") return { kind: "sent", pending: true };
  const later = (fallbackSecs: number): Retry => ({ kind: "at", at: clock + (retryAfter ?? fallbackSecs) });
  const refuse = (message: string, retry: Retry) => ({
    kind: "refused" as const,
    error: new FundingError(message, retry, code),
  });
  switch (code) {
    case "signInRequired":
      // Reached signed in only when the sign-in could not be confirmed (a token Privy did not refresh, say): asking
      // again refreshes it; if it keeps failing, signing out and in again does.
      return refuse("Couldn't confirm your sign-in. Try again, or sign out and back in.", { kind: "now" });
    case "identityUnavailable":
      return refuse("Couldn't check your sign-in just now. Try again in a moment.", later(10));
    case "notYourWallet":
      return refuse("The drip only funds the wallet your sign-in created.", { kind: "never" });
    case "playerHasWallet":
      return refuse("Your play money already went to your other wallet.", { kind: "never" });
    case "walletTaken":
      return refuse("This wallet's play money belongs to another player.", { kind: "never" });
    case "stillPlaying":
      return refuse("You still have mUSDC: trade it first.", { kind: "never" });
    case "continueTooSoon": {
      const wait = retryAfter ?? 0;
      return refuse(`Out of coins for this wallet. Next continue in ${countdown(wait)}.`, {
        kind: "at",
        at: clock + wait,
      });
    }
    case "walletFunded":
      return refuse("This wallet already holds fee SOL; the mUSDC drip only goes to new wallets.", { kind: "never" });
    case "invalidWallet":
      return refuse("This wallet can't receive the mUSDC drip.", { kind: "never" });
    case "tooManyAttempts":
    case "clientLimit":
      return refuse("Too many new players from this network right now.", later(60));
    case "hourlyBudget":
    case "dailyBudget":
      return refuse("The drip has handed out all its mUSDC for now.", later(600));
    case "poolLow":
    case "reserveLow":
      return refuse("The coin box is empty. The operator has been alerted.", later(900));
    case "dripDisabled":
      return refuse("The mUSDC drip is switched off right now.", later(900));
    case "busy":
    case "dripFailed":
    case "chainUnavailable":
      return refuse("The coin didn't drop: devnet didn't take the transfer.", retryAfter ? later(0) : { kind: "now" });
    default:
      return refuse(
        `The coin box answered ${status}${body?.error ? `: ${body.error}` : ""}.`,
        retryAfter ? later(0) : { kind: "now" },
      );
  }
}

/** How long to wait after Privy rate-limits the sign-in check (it names no time). */
export const PROOF_BACKOFF_SECS = 30;

/** How long to wait after Privy answered the sign-in check with no identity token (the app's setting, not the player's). */
export const UNPROVEN_BACKOFF_SECS = 900;

/**
 * Privy refreshed the user but returned no identity token: the app does not have Privy return user data in one
 * (product/web DEPLOY.md). Neither asking again nor signing in again brings one; the operator's setting does.
 */
export class SignInUnproven extends Error {
  override name = "SignInUnproven";
  constructor() {
    super("Privy returned no identity token for this sign-in");
  }
}

/**
 * The identity token Privy handed over, as the drip's proof: one it did not (null, or an empty string from its cookie
 * path) is SignInUnproven, so the drip is never asked without a token.
 */
export function provenToken(token: string | null | undefined): string {
  if (!token) throw new SignInUnproven();
  return token;
}

/**
 * Proving the sign-in failed before the drip was asked: Privy could not hand over a fresh identity token. Its rate limit
 * (429, "too_many_requests") says to wait, and asking again at once only extends it; a sign-in Privy gives no token for
 * (SignInUnproven) waits for the operator; anything else may be retried now.
 */
export function proofFailure(e: unknown, clock: number = now()): FundingError {
  if (e instanceof SignInUnproven)
    return new FundingError("You're signed in, but play money is unavailable right now. Try again later.", {
      kind: "at",
      at: clock + UNPROVEN_BACKOFF_SECS,
    });
  const err = (e ?? {}) as { status?: unknown; code?: unknown; message?: unknown };
  const limited =
    err.status === 429 ||
    err.code === "too_many_requests" ||
    (typeof err.message === "string" && /too many requests/i.test(err.message));
  return limited
    ? new FundingError("The sign-in service is busy. Wait a moment, then try again.", {
        kind: "at",
        at: clock + PROOF_BACKOFF_SECS,
      })
    : new FundingError("Couldn't confirm your sign-in. Try again, or sign out and back in.", { kind: "now" });
}
