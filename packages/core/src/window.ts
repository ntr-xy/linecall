// Window geometry, owned once: which segments a reading's window needs and whether a set of segments provides them.
// The engine uses these to plan fetches and pick a status; checkReading uses them to validate what was printed.

import type { Spec } from "./spec";

/** [beginMs, endMs): the window plus the spec's pre- and post-roll, where tracking happens. */
export type TrackingRange = { beginMs: number; endMs: number };
export type TimedSegment = { sq: number; pdtMs: number; durMs: number };

export function trackingRange(spec: Pick<Spec, "window">, startMs: number): TrackingRange {
  return {
    beginMs: startMs - spec.window.prerollS * 1000,
    endMs: startMs + (spec.window.lengthS + spec.window.postrollS) * 1000,
  };
}

/** The time rule: a segment belongs to a window iff it overlaps the tracking range. */
export const overlaps = (s: TimedSegment, r: TrackingRange): boolean =>
  s.pdtMs < r.endMs && s.pdtMs + s.durMs > r.beginMs;

/** Consecutive sq, each segment starting exactly where the previous one ended. */
export const contiguous = (segs: readonly TimedSegment[]): boolean =>
  segs.every(
    (s, i) => i === 0 || (s.sq === segs[i - 1]!.sq + 1 && s.pdtMs === segs[i - 1]!.pdtMs + segs[i - 1]!.durMs),
  );

/** Contiguous segments that span the whole tracking range. */
export function covers(segs: readonly TimedSegment[], r: TrackingRange): boolean {
  const first = segs[0];
  const last = segs.at(-1);
  return (
    first !== undefined &&
    last !== undefined &&
    contiguous(segs) &&
    first.pdtMs <= r.beginMs &&
    last.pdtMs + last.durMs >= r.endMs
  );
}
