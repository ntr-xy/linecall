// Choosing a window's segments from a source's index. The time rule itself (tracking range, overlap, contiguity,
// coverage) is owned by @parallax/core (window.ts); this only says, when an index cannot provide the range, which
// way it falls short, so each source can classify that by what it knows about its own footage.

import { contiguous, covers, overlaps, type TimedSegment, type TrackingRange } from "@parallax/core";

/** A segment's identity and place in time, as its source lists it. */
export type SegmentInfo = TimedSegment;

export type Selection =
  | { ok: true; segments: SegmentInfo[] }
  | {
      ok: false;
      /**
       * `broken`: around the range the index is not one unbroken run, either because sq numbers are absent (`sq`)
       * or because consecutive sq leave a hole in time (`time`, overlapping the range); otherwise the index is one
       * run that starts after the range begins (`startsLate`) or ends before it ends (`endsEarly`).
       */
      shortfall: "broken" | "startsLate" | "endsEarly";
      gap?: "sq" | "time";
      reason: string;
    };

/** The segments of `index` (ascending sq and time) that overlap `range`, if they cover it. */
export function selectWindow(index: readonly SegmentInfo[], range: TrackingRange): Selection {
  index.forEach((s, i) => {
    if (i > 0 && (s.sq <= index[i - 1]!.sq || s.pdtMs <= index[i - 1]!.pdtMs))
      throw new Error(`source index not ascending at sq ${s.sq}`);
  });
  const lo = firstIndex(index, (s) => s.pdtMs + s.durMs > range.beginMs);
  const hi = firstIndex(index, (s) => s.pdtMs >= range.endMs);
  const sel = index.slice(lo, hi);
  if (!sel.every((s) => overlaps(s, range))) throw new Error("source index overlaps itself");
  if (covers(sel, range)) return { ok: true, segments: sel };
  // The selection with its neighbours: a hole next to the range is as much a break as one inside it.
  const run = [...index.slice(Math.max(lo - 1, 0), lo), ...sel, ...index.slice(hi, hi + 1)];
  const want = `${iso(range.beginMs)}..${iso(range.endMs)}`;
  const span = index.length ? `${iso(index[0]!.pdtMs)}..${iso(end(index.at(-1)!))}` : "nothing";
  if (!contiguous(run)) {
    const at = run.findIndex((s, i) => i > 0 && !contiguous([run[i - 1]!, s]));
    const [prev, s] = [run[at - 1]!, run[at]!];
    const why =
      s.sq !== prev.sq + 1
        ? `sq ${prev.sq + 1}..${s.sq - 1} absent`
        : `${s.pdtMs - end(prev)} ms hole before sq ${s.sq}`;
    const gap = s.sq !== prev.sq + 1 ? "sq" : "time";
    return { ok: false, shortfall: "broken", gap, reason: `footage around ${want} is not one run: ${why}` };
  }
  const shortfall =
    lo === 0 && (sel[0]?.pdtMs ?? index[0]?.pdtMs ?? -Infinity) > range.beginMs ? "startsLate" : "endsEarly";
  return { ok: false, shortfall, reason: `${want} needed; source has ${span}` };
}

function firstIndex<T>(xs: readonly T[], p: (x: T) => boolean): number {
  const i = xs.findIndex(p);
  return i === -1 ? xs.length : i;
}

const end = (s: SegmentInfo) => s.pdtMs + s.durMs;
export const iso = (ms: number) => new Date(ms).toISOString();
