// The one place that decides what a round is doing, for the player. Every screen renders a Stage; none of them reads
// phases, deadlines or market fields to decide for itself.
//
// Protocol (oracle + pm-AMM adapter): a market trades until its pm-AMM end, the instant its window starts; the window
// plays for windowSecs; verifiers commit in [commitStart, commitEnd) and reveal until revealEnd; the round then settles
// Final (median value) or Failed. A market on a Failed window rolls to the feed's next operating window (attempts + 1)
// and resolves NO once attempts reach maxAttempts; on a Final window it resolves YES iff value > threshold.
import type { Market, RoundDetail, RoundSummary } from "../api/types";

export type Stage =
  /** Before the window, and a market on it takes trades. */
  | { kind: "trading"; startsAt: number; priceBps: number }
  /** Before the window, with no market taking trades (none opened, or it cannot trade). */
  | { kind: "upcoming"; startsAt: number }
  /** The counted minute is playing. */
  | { kind: "live"; startsAt: number; endsAt: number }
  /** The minute is over; verifiers are reading the video before the commit phase opens. */
  | { kind: "reading"; commitsFrom: number }
  /** Sealed counts arriving. */
  | { kind: "committing"; commits: number; quorum: number; revealsFrom: number }
  /** Counts being opened. */
  | { kind: "revealing"; reveals: number; commits: number; until: number }
  /** Reveal phase over; the settle transaction has not landed yet. */
  | { kind: "settling" }
  | { kind: "final"; value: number; result: MarketResult | null }
  | { kind: "void"; reason: string; roll: Roll | null };

/** How a market on this round came out, from the player's side. */
export type MarketResult = { outcome: "yes" | "no"; threshold: number };

/** A void round's market: rolled to a later window, or resolved NO after its last attempt. */
export type Roll = { to: number; attempt: number; maxAttempts: number } | { resolvedNo: true; maxAttempts: number };

export type StageInput = {
  round: RoundSummary | RoundDetail;
  /** The market that followed this round's window (marketOn), if any. */
  market: Market | undefined;
  windowSecs: number;
  quorum: number;
  now: number;
};

const isDetail = (r: RoundSummary | RoundDetail): r is RoundDetail => "commits" in r;

export function stageOf({ round, market, windowSecs, quorum, now }: StageInput): Stage {
  const w = round.windowStart;
  switch (round.phase) {
    case "open": {
      const price = market?.pmAmm?.priceBps ?? null;
      const trades = market && market.status === "unresolved" && market.windowStart === w && price !== null && now < w;
      return trades ? { kind: "trading", startsAt: w, priceBps: price } : { kind: "upcoming", startsAt: w };
    }
    case "observing":
      return now < w + windowSecs
        ? { kind: "live", startsAt: w, endsAt: w + windowSecs }
        : { kind: "reading", commitsFrom: round.commitStart };
    case "commit":
      return { kind: "committing", commits: commitCount(round), quorum, revealsFrom: round.commitEnd };
    case "reveal":
      return { kind: "revealing", reveals: revealCount(round), commits: commitCount(round), until: round.revealEnd };
    case "settling":
      return { kind: "settling" };
    case "final": {
      if (round.outcome.kind !== "final") return { kind: "settling" };
      const value = Number(round.outcome.value);
      const result = market ? resultOn(market, value) : null;
      return { kind: "final", value, result };
    }
    case "failed":
      return {
        kind: "void",
        reason: round.outcome.kind === "failed" ? round.outcome.reason : "unknown",
        roll: market ? rollOf(market, w) : null,
      };
  }
}

/**
 * The market that followed window w: a market follows its opening window, then each next operating window it rolls to
 * (one per failed window), so it followed w iff w lies between its opening window and the window it follows now.
 */
export function marketOn(markets: readonly Market[], feed: string, w: number): Market | undefined {
  return markets.find((m) => m.feed === feed && m.opened !== null && m.opened.windowStart <= w && w <= m.windowStart);
}

function resultOn(market: Market, value: number): MarketResult {
  const threshold = Number(market.threshold);
  return { outcome: value > threshold ? "yes" : "no", threshold };
}

function rollOf(market: Market, failedWindow: number): Roll {
  if (market.status === "no" && market.resolved?.value === null)
    return { resolvedNo: true, maxAttempts: market.maxAttempts };
  // Still unresolved (or resolved on a later window): it follows a window after the failed one.
  return {
    to: market.windowStart > failedWindow ? market.windowStart : failedWindow,
    attempt: market.attempts,
    maxAttempts: market.maxAttempts,
  };
}

function commitCount(r: RoundSummary | RoundDetail): number {
  if (!isDetail(r)) return 0;
  return r.account?.commitCount ?? r.commits.length;
}
function revealCount(r: RoundSummary | RoundDetail): number {
  if (!isDetail(r)) return 0;
  return r.account?.revealCount ?? r.commits.filter((c) => c.reveal !== null).length;
}

/** What a void round's reason means to a player: a short headline for the cabinet's display, and the full sentence. */
export type VoidReason = { headline: string; explain: string };

const VOID_REASONS: Record<string, VoidReason> = {
  noQuorum: { headline: "TOO FEW COUNTS", explain: "Too few verifiers revealed a count in time." },
  majorityNotOk: {
    headline: "CAMERA UNREADABLE",
    explain: "Most verifiers couldn't read the camera in that minute: the stream paused or the view didn't match.",
  },
  evidenceDisagreement: {
    headline: "VIDEO MISMATCH",
    explain: "Verifiers didn't fetch the same video, so nobody's count can be trusted.",
  },
  valueSpread: {
    headline: "COUNTS DISAGREED",
    explain: "Verifiers' counts were too far apart to agree on one number.",
  },
  valueOutOfRange: { headline: "COUNT OUT OF RANGE", explain: "The count was outside what the oracle accepts." },
  notOpened: { headline: "NEVER OPENED", explain: "The round wasn't opened before its minute started." },
};

/** Unknown reasons are shown as the protocol names them. */
export const voidReason = (reason: string): VoidReason =>
  VOID_REASONS[reason] ?? { headline: "ROUND VOID", explain: `The oracle marked this round failed (${reason}).` };

/** A verifier's revealed status, in words (the oracle only accepts statuses read from the footage itself). */
export function revealStatusText(status: string): string {
  const known: Record<string, string> = { ok: "counted", view_mismatch: "view didn't match the spec" };
  return known[status] ?? status;
}
