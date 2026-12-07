// A feed's schedule: windows every cadenceSecs from offsetSecs (UTC), and only windows starting in an operating hour
// get rounds. Mirrors the oracle's rule (a window operates iff bit h of hours.mask is set for its UTC start hour).
import type { Feed } from "../api/types";

export type Schedule = Pick<Feed, "cadenceSecs" | "offsetSecs"> & { hours: Pick<Feed["hours"], "mask"> };

export const operates = (s: Schedule, windowStart: number): boolean =>
  ((s.hours.mask >>> new Date(windowStart * 1000).getUTCHours()) & 1) === 1;

/** The first window start at or after t on the feed's grid (operating or not). */
export function gridAtOrAfter(s: Schedule, t: number): number {
  const k = Math.ceil((t - s.offsetSecs) / s.cadenceSecs);
  return s.offsetSecs + k * s.cadenceSecs;
}

/** The first operating window starting at or after t; null when the feed has no operating hour. */
export function nextOperating(s: Schedule, t: number): number | null {
  if (s.hours.mask === 0) return null;
  // At most a day of windows away (every hour bit is checked within 24 h).
  for (let w = gridAtOrAfter(s, t); w < t + 86_400 + s.cadenceSecs; w += s.cadenceSecs) if (operates(s, w)) return w;
  return null;
}

/** Whether the feed is in its operating hours now (a window in this UTC hour would operate). */
export const inHours = (s: Schedule, t: number): boolean =>
  ((s.hours.mask >>> new Date(t * 1000).getUTCHours()) & 1) === 1;
