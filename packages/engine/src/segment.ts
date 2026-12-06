// A fetched segment and the check every source applies to its bytes.
//
// A body is a valid segment of a spec's rung iff @parallax/core's strict demuxer accepts it (which rules out empty
// 200 bodies, partial packets, bad sync bytes, broken PES and PSI), it holds exactly fps × duration access units (S1:
// every segment does; one that ends early on a PES boundary would otherwise pass), its SPS is the rung's encode
// (codec, width, height): the detector's crop means nothing on any other picture, and its first coded slice is an
// IDR slice, so it decodes to the same frames whether or not the segment before it is part of the read (adjacent
// windows must agree on shared footage; a decoder dropping frames before the first IDR would shift every frame
// number). The payload hash is the evidence.

import { MpegTsError, segmentEvidence, videoPayload, type Spec } from "@parallax/core";
import { SegmentDefect, WrongRung } from "./errors";
import { firstSliceType, SpsError, streamFormat } from "./sps";
import type { SegmentInfo } from "./window";

export type FetchedSegment = SegmentInfo & { bytes: Uint8Array; payloadHash: Uint8Array };

type Rung = Spec["source"]["rung"];

/**
 * The frames a segment of `durMs` must hold at `fps`: round(durMs · fps / 1000), accepted iff within 1 ms of it
 * (|durMs · fps − frames · 1000| < fps). A duration is the difference of two starts each rounded to the nearest ms
 * (hls.ts startAfter), so it is less than 1 ms from its frames' exact length: 2066 or 2067 ms for 62 frames at 30 fps.
 * SegmentDefect otherwise.
 */
export function framesIn(durMs: number, fps: number): number {
  const frames = Math.round((durMs * fps) / 1000);
  if (frames < 1 || Math.abs(durMs * fps - frames * 1000) >= fps)
    throw new SegmentDefect(`${durMs} ms at ${fps} fps is not a whole number of frames`);
  return frames;
}

/** What a stream's bytes are as evidence: the video payload hash and the access units it holds. */
export type StreamEvidence = { payloadHash: Uint8Array; accessUnits: number };

/**
 * The checks a segment's bytes pass whatever their place in time: the strict demuxer accepts them, their SPS is the
 * rung's encode and their first coded slice is an IDR slice. SegmentDefect or WrongRung otherwise. The single owner of
 * these checks: validateSegment adds the frame count its index implies, and a file without an index (calibration's
 * loose segments) is checked by this alone.
 */
export function validateStream(bytes: Uint8Array, rung: Rung): StreamEvidence {
  let evidence;
  let format;
  let slice;
  try {
    evidence = segmentEvidence(bytes);
    const es = videoPayload(bytes).payload;
    format = streamFormat(es);
    slice = firstSliceType(es);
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
  if (slice !== 5)
    throw new SegmentDefect(
      slice === null ? "no coded slice in the segment" : `the first coded slice is NAL type ${slice}, not an IDR (5)`,
    );
  return { payloadHash: evidence.payloadHash, accessUnits: evidence.accessUnits };
}

/** The segment's video payload hash, or SegmentDefect if the bytes are not one whole segment of `info` at `rung`. */
export function validateSegment(bytes: Uint8Array, info: SegmentInfo, rung: Rung): Uint8Array {
  const { payloadHash, accessUnits } = validateStream(bytes, rung);
  const frames = framesIn(info.durMs, rung.fps);
  if (accessUnits !== frames)
    throw new SegmentDefect(`${accessUnits} access units, ${info.durMs} ms at ${rung.fps} fps needs ${frames}`);
  return payloadHash;
}
