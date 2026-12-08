// What a binary market "value > threshold" on a feed window may open at, and whether it may open at all: mirrors of
// `oracle::odds::FeedPricing` (eligibility, the history probability, the opening price) and the `oracle::histogram`
// integer statistics under it (the pooled dispersion ratio, the shrunk spread, the normal tail, the shrink toward
// 50%). The constants are the crate's own (constants.json, written by packages/chain/vectors); test/odds-vectors.json,
// written by the oracle's Rust over synthetic feeds, pins every result.

import type { Feed, HourStats } from "./accounts";
import generated from "./constants.json";
import { hourOfDay } from "./schedule";

const C = generated.odds;
const BPS = BigInt(C.bps);
const HALF_BPS = BPS / 2n;
const RATIO_BITS = BigInt(C.ratioFractionBits);
const RATIO_ONE = 1n << RATIO_BITS;
export const MIN_PRICE_BPS = C.minPriceBps;
export const MAX_PRICE_BPS = C.maxPriceBps;
const MAX_VALUE = BigInt(C.maxValue);

/**
 * Upper tail of the standard normal in basis points at z = 0.0, 0.1, ..., 4.0 (`histogram::NORMAL_TAIL_BPS`, private
 * to the crate, so spelled here; the odds vectors sweep z across all of it).
 */
const NORMAL_TAIL_BPS = [
  5000, 4602, 4207, 3821, 3446, 3085, 2743, 2420, 2119, 1841, 1587, 1357, 1151, 968, 808, 668, 548, 446, 359, 287, 228,
  179, 139, 107, 82, 62, 47, 35, 26, 19, 13, 10, 7, 5, 3, 2, 2, 1, 1, 0, 0,
].map(BigInt);

const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

/** `⌊√x⌋` (Newton's method from above). */
function isqrt(x: bigint): bigint {
  if (x < 2n) return x;
  let r = 1n << BigInt(Math.ceil(x.toString(2).length / 2));
  for (;;) {
    const next = (r + x / r) >> 1n;
    if (next >= r) return r;
    r = next;
  }
}

const ceilSqrt = (x: bigint) => {
  const r = isqrt(x);
  return r * r < x ? r + 1n : r;
};

/** `Q(z)` in basis points for `z = zMilli / 1000 >= 0`, interpolated in the table, rounded toward 50%. */
function normalTailBps(zMilli: bigint): bigint {
  const step = zMilli / 100n;
  if (step + 1n >= BigInt(NORMAL_TAIL_BPS.length)) return 0n;
  const i = Number(step);
  const [hi, lo] = [NORMAL_TAIL_BPS[i]!, NORMAL_TAIL_BPS[i + 1]!];
  return hi - ((hi - lo) * (zMilli % 100n)) / 100n;
}

/** `n·T − S²`. */
const n2Variance = (s: HourStats) => BigInt(s.samples) * s.sumSq - s.sum * s.sum;

/** `⌈(n·T − S²)·2^30 / S⌉`; null for a mean of 0. */
function scaledSsOverMean(s: HourStats): bigint | null {
  if (s.sum === 0n) return null;
  const ssN = n2Variance(s);
  return ((ssN / s.sum) << RATIO_BITS) + ceilDiv((ssN % s.sum) << RATIO_BITS, s.sum);
}

/** `PooledDispersion::of`: the pooled ratio in units of 2^-30, or null without an hour of two samples and a mean. */
export function pooledDispersion(hours: readonly HourStats[]): bigint | null {
  let [sum, dof] = [0n, 0n];
  for (const h of hours) {
    if (h.samples < 2) continue;
    const scaled = scaledSsOverMean(h);
    if (scaled === null) continue;
    sum += scaled;
    dof += BigInt(h.samples) - 1n;
  }
  return dof > 0n ? ceilDiv(sum, dof) : null;
}

/** `HourStats::spread`: n²·σ², rounded up. */
function spread(s: HourStats, pooled: bigint | null): bigint {
  const n = BigInt(s.samples);
  const nSum = n * s.sum;
  const own = scaledSsOverMean(s);
  if (pooled === null || own === null) {
    const v = n2Variance(s);
    return v > nSum ? v : nSum;
  }
  const k = BigInt(C.variancePriorSamples);
  let ratio = ceilDiv(own + k * pooled, n + k);
  if (ratio < RATIO_ONE) ratio = RATIO_ONE;
  return nSum * (ratio >> RATIO_BITS) + ceilDiv(nSum * (ratio & (RATIO_ONE - 1n)), RATIO_ONE);
}

/** `HourStats::exceed_probability_bps`: P(value > threshold) in basis points; null without samples. */
export function exceedProbabilityBps(s: HourStats, threshold: bigint, pooled: bigint | null): number | null {
  if (s.samples === 0) return null;
  const n = BigInt(s.samples);
  const num = (2n * threshold + 1n) * n - 2n * s.sum;
  const den = 2n * ceilSqrt(spread(s, pooled));
  if (den === 0n) return 0;
  const tail = normalTailBps(((num < 0n ? -num : num) * 1000n) / den);
  return Number(num >= 0n ? tail : BPS - tail);
}

/** `histogram::shrink_toward_half_bps`: rounds toward 50%. */
export function shrinkTowardHalfBps(pBps: number, samples: number, prior: number): number {
  const p = BigInt(Math.min(pBps, Number(BPS)));
  const w = (BigInt(samples) * BPS) / (BigInt(samples) + BigInt(prior));
  return Number(HALF_BPS + ((p - HALF_BPS) * w) / BPS);
}

/** Why `check_eligible` refuses a market (the oracle's error, camelCase as in the IDL), or null if it may open. */
export type Refusal =
  | "ineligibleThreshold"
  | "feedNotActive"
  | "ineligibleFeedHistory"
  | "ineligibleHourHistory"
  | "ineligibleExpectedValue"
  | "ineligibleFailureRate";

/** `oracle::odds::FeedPricing`: a feed's history ready to price markets on its windows. */
export class FeedPricing {
  /** The feed's pooled dispersion ratio over its operating hours (units of 2^-30), or null. */
  readonly pooled: bigint | null;

  constructor(readonly feed: Feed) {
    this.pooled = pooledDispersion(feed.histogram.filter((_, hour) => ((feed.hours >>> hour) & 1) === 1));
  }

  hourStats(windowStart: bigint | number): HourStats {
    return this.feed.histogram[hourOfDay(windowStart)]!;
  }

  /** P(value > threshold) for the window, in basis points; null without samples in its hour. */
  historyProbabilityBps(windowStart: bigint | number, threshold: bigint): number | null {
    return exceedProbabilityBps(this.hourStats(windowStart), threshold, this.pooled);
  }

  /** The opening price of "value > threshold" on the window, in basis points. */
  openingPriceBps(windowStart: bigint | number, threshold: bigint): number {
    const stats = this.hourStats(windowStart);
    const p = this.historyProbabilityBps(windowStart, threshold);
    const shrunk = p === null ? Number(HALF_BPS) : shrinkTowardHalfBps(p, stats.samples, C.openingPriorSamples);
    return Math.min(Math.max(shrunk, MIN_PRICE_BPS), MAX_PRICE_BPS);
  }

  /**
   * The refusals that hold for every window, whatever its hour and threshold: the feed's status and its history across
   * hours (clean rounds, recorded rounds, failure rate), each that applies, in the oracle's order. `refusal` names only
   * the first reason for one window, so an hour short of samples can hide a failure rate that refuses every window.
   */
  feedRefusals(): Refusal[] {
    const f = this.feed;
    const out: Refusal[] = [];
    if (f.status !== "active") out.push("feedNotActive");
    const recorded = f.cleanRounds + f.failures;
    if (f.cleanRounds < BigInt(C.minCleanRounds) || recorded < BigInt(C.minFailureSamples))
      out.push("ineligibleFeedHistory");
    // The rate is judged only once enough rounds are recorded, as the oracle does.
    else if ((f.failures * BPS) / recorded > BigInt(C.maxFailureRateBps)) out.push("ineligibleFailureRate");
    return out;
  }

  /** `check_eligible`: null if the market may open, else the oracle's refusal, checked in its order. */
  refusal(windowStart: bigint | number, threshold: bigint): Refusal | null {
    const f = this.feed;
    if (threshold >= MAX_VALUE) return "ineligibleThreshold";
    if (f.status !== "active") return "feedNotActive";
    if (f.cleanRounds < BigInt(C.minCleanRounds)) return "ineligibleFeedHistory";
    const stats = this.hourStats(windowStart);
    if (stats.samples < C.minHourSamples) return "ineligibleHourHistory";
    if (stats.sum / BigInt(stats.samples) < BigInt(C.minExpectedValue)) return "ineligibleExpectedValue";
    const recorded = f.cleanRounds + f.failures;
    if (recorded < BigInt(C.minFailureSamples)) return "ineligibleFeedHistory";
    if ((f.failures * BPS) / recorded > BigInt(C.maxFailureRateBps)) return "ineligibleFailureRate";
    const p = this.historyProbabilityBps(windowStart, threshold);
    if (p === null) return "ineligibleHourHistory";
    if (p < MIN_PRICE_BPS || p > MAX_PRICE_BPS) return "ineligibleThreshold";
    return null;
  }
}
