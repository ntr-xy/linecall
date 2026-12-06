// A capture directory as fetched (spike S1's layout: report.json and <sq>.ts) read as an index of segments, the one
// way view calibration (view-calibration-input.ts) and the slit-scan (scripts/slitscan.ts) time its segments.
//
// The report lists each segment's sq, start (`pdt`, RFC 3339 to the ms) and EXTINF as a float (`durationS`). A
// segment's frames are its EXTINF's (hls.ts segmentFrames, of round(durationS · 10⁶) µs, the float being the EXTINF's
// decimal to the µs). Its duration is the next segment's start minus its own when the next sq starts there, within
// 1 ms of its frames' exact length (segment.ts framesIn), as a playlist's durations are; otherwise (the last segment,
// or a hole before the next) its own end on the frame clock (hls.ts startAfter: its start plus its frames, floored).

import { z } from "zod";
import { PlaylistError, segmentFrames, startAfter } from "./hls";
import { SegmentDefect } from "./errors";
import { framesIn } from "./segment";
import { parseRfc3339Ms } from "./time";
import type { SegmentInfo } from "./window";

export const ReportSegments = z.array(
  z.object({ sq: z.int().min(0), pdt: z.iso.datetime(), durationS: z.number().positive() }),
);
export type ReportSegments = z.output<typeof ReportSegments>;

export class CaptureReportError extends Error {
  override name = "CaptureReportError";
}

/** The report's segments as an index at `fps`; CaptureReportError if an EXTINF is not a whole number of frames. */
export function reportIndex(segments: ReportSegments, fps: number): SegmentInfo[] {
  const starts = segments.map((s) => parseRfc3339Ms(s.pdt));
  return segments.map((s, i) => {
    let frames;
    try {
      frames = segmentFrames(Math.round(s.durationS * 1_000_000), fps);
    } catch (e) {
      if (e instanceof PlaylistError) throw new CaptureReportError(`sq ${s.sq}: ${s.durationS} s: ${e.message}`);
      throw e;
    }
    const pdtMs = starts[i]!;
    const next = segments[i + 1];
    const toNext = next?.sq === s.sq + 1 ? starts[i + 1]! - pdtMs : null;
    const durMs = toNext !== null && holds(toNext, frames, fps) ? toNext : startAfter(pdtMs, frames, fps).pdtMs - pdtMs;
    return { sq: s.sq, pdtMs, durMs };
  });
}

/** Whether a segment of `frames` frames may last `durMs` (framesIn). */
function holds(durMs: number, frames: number, fps: number): boolean {
  try {
    return framesIn(durMs, fps) === frames;
  } catch (e) {
    if (e instanceof SegmentDefect) return false;
    throw e;
  }
}
