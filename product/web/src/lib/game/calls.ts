// Free calls, scored: an over/under call on a round without a market, against the hour's usual count, decided by the
// round's verified count like a market would be ("over" wins when the count is more than the line), void when the
// round fails. The player's record (streak, best, won and lost) follows from the decided calls alone.
import type { RoundSummary } from "../api/types";

export type CallResult = { kind: "won" | "lost"; value: number } | { kind: "void" };

export type Call = {
  side: "over" | "under";
  line: number;
  /** The called minute's window start (unix s); absent on calls stored before calls were scored. */
  windowStart?: number;
  /** Set once the round has a verified count, or failed. */
  result?: CallResult;
};

/** Whether the call is right about a verified count: "over" when the count is more than the line, else "under". */
export const calledIt = (call: Pick<Call, "side" | "line">, value: number): boolean =>
  (call.side === "over") === value > call.line;

/** The call's result from its round's outcome; null while the round is pending. */
export function scoreCall(call: Pick<Call, "side" | "line">, outcome: RoundSummary["outcome"]): CallResult | null {
  if (outcome.kind === "pending") return null;
  if (outcome.kind === "failed") return { kind: "void" };
  const value = Number(outcome.value);
  return { kind: calledIt(call, value) ? "won" : "lost", value };
}

export type CallRecord = {
  /** Wins in a row, up to the latest decided call. */
  streak: number;
  best: number;
  won: number;
  lost: number;
  /** Every call with its round, the latest first. */
  calls: { round: string; call: Call }[];
};

/** The record of every call the player made, from the store's rounds. Void and undecided calls neither count nor
 *  break a streak. */
export function callRecord(rounds: Readonly<Record<string, { call?: Call }>>): CallRecord {
  const calls = Object.entries(rounds)
    .flatMap(([round, r]) => (r.call ? [{ round, call: r.call }] : []))
    .sort((a, b) => (b.call.windowStart ?? 0) - (a.call.windowStart ?? 0));
  const decided = calls.flatMap((c) => (c.call.result && c.call.result.kind !== "void" ? [c.call.result.kind] : []));
  let streak = 0;
  while (streak < decided.length && decided[streak] === "won") streak++;
  let best = 0;
  let run = 0;
  for (const kind of [...decided].reverse()) {
    run = kind === "won" ? run + 1 : 0;
    best = Math.max(best, run);
  }
  return {
    streak,
    best,
    won: decided.filter((k) => k === "won").length,
    lost: decided.filter((k) => k === "lost").length,
    calls,
  };
}
