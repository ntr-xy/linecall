// The player's own, off-chain play: their tap count of a minute, and free "calls" (over/under) on rounds without a
// market, scored once their round settles (lib/game/calls.ts; useCallScorer records the results). Kept in this browser
// only, keyed by round; nothing here touches the chain or the leaderboard.
import type { Call, CallResult } from "../game/calls";
import { stored } from "../stored";

export type { Call };
/** Which payout moment the player has already been shown for a round, so its sound and splash play once. */
export type Moment = "win" | "miss";
export type MyRound = { taps?: number; call?: Call; seen?: Moment };

const rounds = stored<Record<string, MyRound>>("parallax.rounds.v1", {}, (raw) => {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("not a record of rounds");
  return raw as Record<string, MyRound>;
});

const update = (round: string, patch: (r: MyRound) => MyRound): void =>
  rounds.update((all) => ({ ...all, [round]: patch(all[round] ?? {}) }));

export const tap = (round: string): void => update(round, (r) => ({ ...r, taps: (r.taps ?? 0) + 1 }));
/** Calls (or re-calls, before the minute starts) the round: a new call has no result. */
export const call = (round: string, c: Omit<Call, "result">): void => update(round, (r) => ({ ...r, call: c }));
/** Records the called round's result (lib/game/calls.ts scoreCall). */
export const settleCall = (round: string, result: CallResult): void =>
  update(round, (r) => (r.call ? { ...r, call: { ...r.call, result } } : r));
export const markSeen = (round: string, m: Moment): void => update(round, (r) => ({ ...r, seen: m }));

export const useMyRounds = (): Record<string, MyRound> => rounds.use();
export const useMyRound = (round: string | undefined): MyRound =>
  rounds.use((all) => (round ? (all[round] ?? EMPTY) : EMPTY));
const EMPTY: MyRound = {};
