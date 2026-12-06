// A capture directory as fetched (spike S1's layout: report.json and <sq>.ts) read as an index of segments, the one
// way view calibration (view-calibration-input.ts) and the slit-scan (scripts/slitscan.ts) time its segments.
//
// The report lists each segment's sq, start (`pdt`, RFC 3339 to the ms) and EXTINF as a float (`durationS`). The
// segments are timed as a playlist times them (hls.ts): a segment's frames are its EXTINF's (segmentFrames, of
// round(durationS · 10⁶) µs, the float being the EXTINF's decimal to the µs), and its start is the anchor plus the
// frames since it, to the nearest ms (startAfter), its duration lasting to its end by the same rule. The anchor is the
// first segment's pdt, and again the pdt of a segment after an absent sq (whose frames are unknown). Every other
// segment's recorded pdt must be that start: the S1 tool that wrote the reports is not in this repository, so how it
// timed a segment after a non-whole-ms one is not known, and a report that disagrees is refused rather than re-timed.

import { z } from "zod";
import { PlaylistError, segmentFrames, startAfter } from "./hls";
import { parseRfc3339Ms } from "./time";
import type { SegmentInfo } from "./window";

export const ReportSegments = z.array(
  z.object({ sq: z.int().min(0), pdt: z.iso.datetime(), durationS: z.number().positive() }),
);
export type ReportSegments = z.output<typeof ReportSegments>;

export class CaptureReportError extends Error {
  override name = "CaptureReportError";
}

/**
 * The report's segments as an index at `fps`; CaptureReportError if an EXTINF is not whole frames, or a pdt is not
 * where its anchor's frames put it.
 */
export function reportIndex(segments: ReportSegments, fps: number): SegmentInfo[] {
  let anchorMs = 0;
  let cf = 0;
  return segments.map((s, i) => {
    let frames;
    try {
      // report.json stores the EXTINF as a JSON number, not its text, so extinfUs cannot read it: the float nearest
      // a decimal of at most 6 places is within 1e-15 relative of it, so rounding its µs recovers that decimal.
      frames = segmentFrames(Math.round(s.durationS * 1_000_000), fps);
    } catch (e) {
      if (e instanceof PlaylistError) throw new CaptureReportError(`sq ${s.sq}: ${s.durationS} s: ${e.message}`);
      throw e;
    }
    const recorded = parseRfc3339Ms(s.pdt);
    if (i === 0 || s.sq !== segments[i - 1]!.sq + 1) [anchorMs, cf] = [recorded, 0];
    const pdtMs = startAfter(anchorMs, cf, fps);
    if (recorded !== pdtMs)
      throw new CaptureReportError(
        `sq ${s.sq}: recorded at ${s.pdt}, its anchor's frames put it at ${new Date(pdtMs).toISOString()}`,
      );
    cf += frames;
    return { sq: s.sq, pdtMs, durMs: startAfter(anchorMs, cf, fps) - pdtMs };
  });
}
