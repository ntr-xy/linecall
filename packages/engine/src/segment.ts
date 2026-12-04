// A fetched segment and the check every source applies to its bytes.
//
// A body is a valid segment of a spec's rung iff @parallax/core's strict demuxer accepts it (which rules out empty
// 200 bodies, partial packets, bad sync bytes, broken PES and PSI), it holds exactly fps × duration access units (S1:
// every segment does; one that ends early on a PES boundary would otherwise pass), and its SPS is the rung's encode
// (codec, width, height): the detector's crop means nothing on any other picture. The payload hash is the evidence.

import { MpegTsError, segmentEvidence, videoPayload, type Spec } from "@parallax/core";
import { SegmentDefect, WrongRung } from "./errors";
import { SpsError, streamFormat } from "./sps";
import type { SegmentInfo } from "./window";

export type FetchedSegment = SegmentInfo & { bytes: Uint8Array; payloadHash: Uint8Array };

type Rung = Spec["source"]["rung"];

/** The frames a segment of `durMs` must hold at `fps`; SegmentDefect if that is not a whole number. */
export function framesIn(durMs: number, fps: number): number {
  if ((durMs * fps) % 1000 !== 0) throw new SegmentDefect(`${durMs} ms at ${fps} fps is not a whole number of frames`);
  return (durMs * fps) / 1000;
}

/** The segment's video payload hash, or SegmentDefect if the bytes are not one whole segment of `info` at `rung`. */
export function validateSegment(bytes: Uint8Array, info: SegmentInfo, rung: Rung): Uint8Array {
  let evidence;
  let format;
  try {
    evidence = segmentEvidence(bytes);
    format = streamFormat(videoPayload(bytes).payload);
  } catch (e) {
    if (e instanceof MpegTsError || e instanceof SpsError)
      throw new SegmentDefect(`not a valid segment (${bytes.length} bytes): ${e.message}`);
    throw e;
  }
  // A well-formed body of another encode first: no retry of the same rendition can fix that.
  if (format.codec !== rung.codec || format.width !== rung.width || format.height !== rung.height)
    throw new WrongRung(
      `carries ${format.width}x${format.height} ${format.codec}, the rung is ${rung.width}x${rung.height} ${rung.codec}`,
    );
  const frames = framesIn(info.durMs, rung.fps);
  if (evidence.accessUnits !== frames)
    throw new SegmentDefect(
      `${evidence.accessUnits} access units, ${info.durMs} ms at ${rung.fps} fps needs ${frames}`,
    );
  return evidence.payloadHash;
}
