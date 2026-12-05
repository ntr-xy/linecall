// The engine's extension points (architecture §3.2):
//
//   SegmentSource ──> Evidence ──> Decoder ──> ViewCheck ──> Detector ──> Metric ──> Reading
//
// Each stage is an interface chosen by the spec's `kind` fields (see engine.ts); new detectors, metrics and view
// checks are new implementations plus a new spec, never changes here.

import type { Reading, SourceLocator, TrackingRange } from "@parallax/core";
import type { Deadline } from "./deadline";
import type { Box } from "./geometry";
import type { FetchedSegment } from "./segment";
import type { SegmentInfo } from "./window";

// ---------------------------------------------------------------------------------------------------------------
// Sources

/**
 * A source of a feed's segments. Its failures follow errors.ts: FeedDown and FootageMissing only on positive evidence
 * about the feed, the non-reading errors for everything else.
 */
export interface SegmentSource {
  /** For diagnostics. */
  readonly description: string;
  /** The stream it serves: every segment it plans and fetches is this stream's. */
  readonly locator: SourceLocator;
  /** The contiguous segments covering `range` (window.ts), ascending sq. */
  plan(range: TrackingRange): Promise<SegmentInfo[]>;
  /** A planned segment's validated bytes (segment.ts) and payload hash. */
  fetch(segment: SegmentInfo): Promise<FetchedSegment>;
}

// ---------------------------------------------------------------------------------------------------------------
// Decoding

/** How a consumer wants each frame: cropped, scaled, padded, in one pixel format. */
export type FrameGeometry = {
  crop: { x: number; y: number; w: number; h: number };
  scale: { w: number; h: number };
  /** Output size; the scaled image sits top-left, the rest is `pad.gray`. */
  pad: { w: number; h: number; gray: number };
  /**
   * bgr24: the spec's explicit YUV→BGR conversion (decode.convert). luma: the decoded Y plane exactly as coded (one
   * byte per pixel, no conversion, so the spec's matrix and range do not apply).
   */
  pixelFormat: "bgr24" | "luma";
};

/**
 * What to decode: frames firstSampled, firstSampled + sampleEvery, … (counted from the first frame of the first
 * segment; decode.ts firstSampled anchors them on the stream's absolute frame number), each in the given geometry.
 */
export type FramePlan = FrameGeometry & { sampleEvery: number; firstSampled: number };

/** A decoded frame. `index` counts every source frame from the first frame of the first segment. */
export type Frame = { index: number; pixels: Uint8Array };

export interface Decoder {
  /** Ends with ReadTimedOut if `deadline` passes first (deadline.ts). */
  frames(segments: readonly FetchedSegment[], plan: FramePlan, deadline: Deadline): AsyncIterable<Frame>;
}

// ---------------------------------------------------------------------------------------------------------------
// View check

type OkReading = Extract<Reading, { status: "ok" }>;
type MismatchReading = Extract<Reading, { status: "view_mismatch" }>;

export type ViewOutcome =
  { matches: true; view: OkReading["view"] } | { matches: false; view: MismatchReading["view"] };

export interface ViewCheck {
  /**
   * Whether the window shows the spec's reference view. May decode the segments itself, at any plan it needs, within
   * the read's deadline.
   */
  check(segments: readonly FetchedSegment[], decoder: Decoder, deadline: Deadline): Promise<ViewOutcome>;
}

// ---------------------------------------------------------------------------------------------------------------
// Detection

/** One detected object. Integers: everything after the detector is exact. */
export type Detection = { box: Box; cls: number };

export interface Detector {
  /** How frames must be decoded for this detector. */
  readonly geometry: FrameGeometry;
  detect(pixels: Uint8Array): Promise<Detection[]>;
}

// ---------------------------------------------------------------------------------------------------------------
// Metric

/** One detector pass: `step` counts sampled frames from 0, `frame` is the source frame index. */
export type Sample = { step: number; frame: number; detections: readonly Detection[] };

export type MetricResult = { value: number; metric: OkReading["metric"] };

export interface Metric {
  observe(sample: Sample): void;
  finish(): MetricResult;
  /** Lines for the run's diagnostics (stderr), not part of the Reading. */
  diagnostics(): string[];
}

/**
 * Maps source frame indices to window time. Frame k of the window's first segment is at
 * firstPdtMs + k * 1000 / fps; times are reported relative to the window start, in ms.
 */
export type FrameClock = {
  /** First segment's PDT minus window start, ms (≤ 0 when there is preroll). */
  offsetMs: number;
  fps: number;
  lengthMs: number;
};
