// What the street has done lately: the material a player reads to make a call (not a coin flip).
import type { Feed } from "../api/types";
import type { BoardRow } from "./cab";

/** The feed's mean count for the window's UTC hour, from its on-chain hour histogram; null without samples. */
export function usualCount(feed: Pick<Feed, "histogram">, windowStart: number): number | null {
  const hour = new Date(windowStart * 1000).getUTCHours();
  const mean = feed.histogram.find((h) => h.hour === hour)?.mean;
  return mean === null || mean === undefined ? null : Number(mean);
}

export type Past = { windowStart: number; address: string } & ({ value: number } | { void: true });

/** The latest settled rounds, oldest first: their verified counts, or void. */
export function recentCounts(board: readonly BoardRow[], n: number): Past[] {
  return board
    .flatMap((r): Past[] =>
      r.stage.kind === "final"
        ? [{ windowStart: r.round.windowStart, address: r.round.address, value: r.stage.value }]
        : r.stage.kind === "void"
          ? [{ windowStart: r.round.windowStart, address: r.round.address, void: true }]
          : [],
    )
    .slice(0, n)
    .reverse();
}
