// The player's own, off-chain play: their tap count of a minute, and free "calls" (over/under) on rounds without a
// market. Kept in this browser only, keyed by round; nothing here touches the chain or the leaderboard.
import { useSyncExternalStore } from "react";

export type Call = { side: "over" | "under"; line: number };
export type MyRound = { taps?: number; call?: Call };

const KEY = "parallax.rounds.v1";
const listeners = new Set<() => void>();
let state: Record<string, MyRound> = load();

function load(): Record<string, MyRound> {
  if (typeof localStorage === "undefined") return {};
  const raw = localStorage.getItem(KEY);
  if (raw === null) return {};
  try {
    return JSON.parse(raw) as Record<string, MyRound>;
  } catch {
    // A corrupt entry (an old format, a manual edit): start a clean record rather than crash the game.
    localStorage.removeItem(KEY);
    return {};
  }
}

function update(round: string, patch: (r: MyRound) => MyRound): void {
  state = { ...state, [round]: patch(state[round] ?? {}) };
  localStorage.setItem(KEY, JSON.stringify(state));
  for (const l of listeners) l();
}

export const tap = (round: string): void => update(round, (r) => ({ ...r, taps: (r.taps ?? 0) + 1 }));
export const call = (round: string, c: Call): void => update(round, (r) => ({ ...r, call: c }));

const subscribe = (l: () => void) => (listeners.add(l), () => listeners.delete(l));
export const useMyRound = (round: string | undefined): MyRound =>
  useSyncExternalStore(subscribe, () => (round ? (state[round] ?? EMPTY) : EMPTY));
export const useMyRounds = (): Record<string, MyRound> => useSyncExternalStore(subscribe, () => state);
const EMPTY: MyRound = {};
