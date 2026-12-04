// The time rule (architecture §3.3): a window [start, end) is read from every segment that overlaps
// [start − preroll, end + postroll). Tracking runs over all of it; only crossings timed inside [start, end) count.

import type { Spec } from "@parallax/core";

/** A half-open interval of wall-clock time, epoch ms. */
export type TimeRange = { startMs: number; endMs: number };

/** A segment's identity and place in time, as its source lists it. */
export type SegmentInfo = { sq: number; pdtMs: number; durMs: number };

/** The footage a window needs: [start − preroll, start + length + postroll). */
export function captureRange(spec: Spec, startMs: number): TimeRange {
  const { lengthS, prerollS, postrollS } = spec.window;
  return { startMs: startMs - prerollS * 1000, endMs: startMs + (lengthS + postrollS) * 1000 };
}

export type WindowPlan =
  { ok: true; segments: SegmentInfo[] } | { ok: false; status: "missing_segments" | "feed_down"; reason: string };

/**
 * Choose the segments covering `range` from a source's index (ascending sq). The selection must be one unbroken run
 * of footage: consecutive sq numbers, each starting where the previous one ends, from at or before range start to at
 * or after range end. Footage the source no longer (or never) had is `missing_segments`; a hole in the feed's own
 * timeline (the stream stopped and restarted) is `feed_down`.
 */
export function planWindow(index: readonly SegmentInfo[], range: TimeRange): WindowPlan {
  index.forEach((s, i) => {
    if (i > 0 && s.sq <= index[i - 1]!.sq) throw new Error(`source index not ascending at sq ${s.sq}`);
  });
  const sel = index.filter((s) => s.pdtMs < range.endMs && s.pdtMs + s.durMs > range.startMs);
  const span = index.length ? `${iso(index[0]!.pdtMs)}..${iso(end(index.at(-1)!))}` : "nothing";
  const missing = (reason: string): WindowPlan => ({ ok: false, status: "missing_segments", reason });
  const first = sel[0];
  const last = sel.at(-1);
  if (!first || !last)
    return missing(`no segment overlaps ${iso(range.startMs)}..${iso(range.endMs)}; source has ${span}`);
  for (let i = 1; i < sel.length; i++) {
    const prev = sel[i - 1]!;
    const s = sel[i]!;
    if (s.sq !== prev.sq + 1) return missing(`sq ${prev.sq + 1}..${s.sq - 1} absent from the source`);
    if (s.pdtMs !== end(prev))
      return {
        ok: false,
        status: "feed_down",
        reason: `feed timeline broken at sq ${s.sq}: starts ${s.pdtMs - end(prev)} ms after sq ${prev.sq} ends`,
      };
  }
  if (first.pdtMs > range.startMs)
    return missing(`source footage starts at ${iso(first.pdtMs)}, after ${iso(range.startMs)}`);
  if (end(last) < range.endMs) return missing(`source footage ends at ${iso(end(last))}, before ${iso(range.endMs)}`);
  return { ok: true, segments: sel };
}

const end = (s: SegmentInfo) => s.pdtMs + s.durMs;
export const iso = (ms: number) => new Date(ms).toISOString();
