// A fetched segment and the check every source applies to its bytes.
//
// A body is a valid segment iff @parallax/core's strict demuxer accepts it (which rules out empty 200 bodies, partial
// packets, bad sync bytes, broken PES and PSI) and it holds exactly fps × duration access units (S1: every segment
// does; one that ends early on a PES boundary would otherwise pass). The payload hash is the segment's evidence.

import { MpegTsError, segmentEvidence } from "@parallax/core";
import { SegmentDefect } from "./errors";
import type { SegmentInfo } from "./window";

export type FetchedSegment = SegmentInfo & { bytes: Uint8Array; payloadHash: Uint8Array };

/** The frames a segment of `durMs` must hold at `fps`; SegmentDefect if that is not a whole number. */
export function framesIn(durMs: number, fps: number): number {
  if ((durMs * fps) % 1000 !== 0) throw new SegmentDefect(`${durMs} ms at ${fps} fps is not a whole number of frames`);
  return (durMs * fps) / 1000;
}

/** The segment's video payload hash, or SegmentDefect if the bytes are not one whole segment of `info`. */
export function validateSegment(bytes: Uint8Array, info: SegmentInfo, fps: number): Uint8Array {
  let evidence;
  try {
    evidence = segmentEvidence(bytes);
  } catch (e) {
    if (e instanceof MpegTsError) throw new SegmentDefect(`not a valid segment (${bytes.length} bytes): ${e.message}`);
    throw e;
  }
  const frames = framesIn(info.durMs, fps);
  if (evidence.accessUnits !== frames)
    throw new SegmentDefect(`${evidence.accessUnits} access units, ${info.durMs} ms at ${fps} fps needs ${frames}`);
  return evidence.payloadHash;
}
