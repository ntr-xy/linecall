// A feed's windows and operating hours: mirrors of `oracle::schedule` (and `oracle::state::hour_of_day`), the
// programs' one definition of which windows operate and which operating window comes next. test/vectors.json,
// written by those Rust functions themselves (packages/chain/vectors), pins every one of them, so the client and the
// programs cannot drift. Times are unix seconds (i64); cadence, offset and hours are the Feed's u32 fields.
//
// A feed's windows start at `offsetSecs + k · cadenceSecs`. Its `hours` mask has bit h set when the windows starting
// in UTC hour h are operating: only those get rounds, are recorded, count as failures or as never opened, and are
// followed by markets.

import type { Feed } from "./accounts";

const SECONDS_PER_HOUR = 3_600n;
const SECONDS_PER_DAY = 86_400n;
const HOURS_PER_DAY = 24;
const I64_MIN = -(1n << 63n);
const I64_MAX = (1n << 63n) - 1n;

/** Every hour of the day operating (`oracle::schedule::ALL_HOURS`). */
export const ALL_HOURS = (1 << HOURS_PER_DAY) - 1;

/** What the schedule depends on: a Feed's cadence, offset and operating hours. */
export type Schedule = Pick<Feed, "cadenceSecs" | "offsetSecs" | "hours">;

function i64(v: bigint | number, what: string): bigint {
  const n = BigInt(v);
  if (n < I64_MIN || n > I64_MAX) throw new RangeError(`${what} is not an i64: ${n}`);
  return n;
}

function u32(v: number, what: string): number {
  if (!Number.isInteger(v) || v < 0 || v > 0xffff_ffff) throw new RangeError(`${what} is not a u32: ${v}`);
  return v;
}

const remEuclid = (a: bigint, m: bigint) => ((a % m) + m) % m;

/** UTC hour of day (0..24) of a unix timestamp: the feed histogram's index (`oracle::state::hour_of_day`). */
export const hourOfDay = (unixSecs: bigint | number): number =>
  Number(remEuclid(i64(unixSecs, "time"), SECONDS_PER_DAY) / SECONDS_PER_HOUR);

/** Whether the window starting at `windowStart` operates under `hours`: its UTC hour's bit is set. */
export function isOperating(hours: number, windowStart: bigint | number): boolean {
  return ((u32(hours, "hours") >>> hourOfDay(windowStart)) & 1) === 1;
}

const firstAtOrAfter = (cadence: bigint, offset: bigint, t: bigint) => t + remEuclid(offset - t, cadence);

/**
 * The first operating window (under the schedule's hours) at or after `t`, among the windows starting before
 * `t + 1 day + cadence` (the search horizon); null if there is none in the horizon, if the cadence is 0, or if the
 * window is not an i64 (`oracle::schedule::operating_window_at_or_after`). Every registered feed's hours fit its
 * cadence, so for a feed the answer is null only at the end of time.
 *
 * The feed's next operating window after `t` (`Feed::next_operating_window_after`, what a Round snapshots as
 * `nextWindowStart`) is `operatingWindowAtOrAfter(feed, t + 1)`.
 */
export function operatingWindowAtOrAfter(schedule: Schedule, t: bigint | number): bigint | null {
  const cadence = BigInt(u32(schedule.cadenceSecs, "cadence"));
  const offset = BigInt(u32(schedule.offsetSecs, "offset"));
  const hours = u32(schedule.hours, "hours");
  const time = i64(t, "time");
  if (cadence === 0n) return null;
  const horizon = time + SECONDS_PER_DAY + cadence;
  let window = firstAtOrAfter(cadence, offset, time);
  while (window < horizon) {
    if (window > I64_MAX) return null;
    if (isOperating(hours, window)) return window;
    // On to the first window of the next UTC hour.
    window = firstAtOrAfter(cadence, offset, window - remEuclid(window, SECONDS_PER_HOUR) + SECONDS_PER_HOUR);
  }
  return null;
}
