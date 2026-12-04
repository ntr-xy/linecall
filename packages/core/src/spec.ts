// Spec v1: the pinned recipe that turns a window of a camera feed into one Reading.
//
// Format: integer-only JCS (jcs.ts). Coordinates are in 1e-4 of the frame dimension, thresholds and ratios in 1e-3.
// Hash: sha256("parallax/spec/v1\n" || bytes) over the stored file bytes, which must already be canonical; so
// `(printf 'parallax/spec/v1\n'; cat specs/<hash>.json) | shasum -a 256` verifies a spec with no tooling.
// A spec only describes how to read; quorum, tolerance and outage policy live on-chain (Config/Feed/Round).
// Mirror: crates/parallax-core/src/spec.rs (hash only). Locked by vectors/spec_hash.json.

import { z } from "zod";
import { ascii, sha256, toHex } from "./bytes";
import { canonicalBytes, parseCanonical } from "./jcs";
import { ascending, frameUnit, milli, nat, pos, semver, sha256Hex, sortedUnique } from "./schema";

export const SPEC_TAG = ascii("parallax/spec/v1\n");

/** [x0, y0, x1, y1], non-empty. */
const rect = z
  .tuple([frameUnit, frameUnit, frameUnit, frameUnit])
  .refine(([x0, y0, x1, y1]) => x0 < x1 && y0 < y1, "empty rectangle");
/** [x1, y1, x2, y2], two distinct points. */
const segment = z
  .tuple([frameUnit, frameUnit, frameUnit, frameUnit])
  .refine(([x1, y1, x2, y2]) => x1 !== x2 || y1 !== y2, "degenerate line");

const source = z.strictObject({
  platform: z.literal("youtube"),
  video: z.string().regex(/^[A-Za-z0-9_-]{11}$/, "YouTube video id"),
  /** The ladder rung; any rendition (itag) carrying this exact H.264 encode satisfies it. */
  rung: z.strictObject({
    width: pos,
    height: pos,
    fps: pos,
    codec: z.string().regex(/^avc1\.[0-9a-f]{6}$/, "lowercase RFC 6381 avc1 codec"),
  }),
});

const window = z.strictObject({
  lengthS: pos,
  /** Tracking context before and after the window; only crossings timed inside [start, end) count. */
  prerollS: nat,
  postrollS: nat,
});

/** libswscale scaling algorithms. */
export const SCALERS = [
  "area",
  "bicubic",
  "bicublin",
  "bilinear",
  "fast_bilinear",
  "gauss",
  "lanczos",
  "neighbor",
  "sinc",
  "spline",
] as const;
/**
 * libswscale modifier flags that change the engine's output and so may be pinned. The engine decodes on the C path
 * (SIMD off), where `bitexact` and `full_chroma_inp` were measured to change nothing (ffmpeg 9.0, Tokyo window 1):
 * they are not accepted, so equal recipes have one spelling.
 */
export const SCALER_FLAGS = ["accurate_rnd", "full_chroma_int"] as const;
/** YUV→RGB matrix and range the decoder converts with, regardless of what the stream's metadata says. */
export const COLOR_MATRICES = ["bt601", "bt709"] as const;
export const COLOR_RANGES = ["pc", "tv"] as const;

const decode = z.strictObject({
  /** ffmpeg major.minor the engine must run. */
  ffmpeg: z.string().regex(/^\d+\.\d+$/, "major.minor"),
  /**
   * The frame scaler, as typed values the engine maps to libswscale itself: a spec never supplies raw filter text,
   * and equal recipes have one spelling (flags sorted, unique).
   */
  scaler: z.enum(SCALERS),
  scalerFlags: z.array(z.enum(SCALER_FLAGS)).refine(sortedUnique, "scalerFlags must be sorted and unique"),
  /** The YUV→BGR conversion (done with the scaler above), stated rather than read from the stream. */
  colorMatrix: z.enum(COLOR_MATRICES),
  colorRange: z.enum(COLOR_RANGES),
  /**
   * Run the detector on every Nth frame, counted on the stream's absolute frame number (a segment's PDT × fps), so
   * windows that share footage sample the same frames.
   */
  sampleEvery: pos,
});

const yolox = z.strictObject({
  kind: z.literal("yolox"),
  /** Model identity; models/manifest.json maps it to a file. */
  sha256: sha256Hex,
  /** Network input [width, height], multiples of 32. */
  input: z.tuple([pos, pos]).refine(([w, h]) => w % 32 === 0 && h % 32 === 0, "input must be multiples of 32"),
  /** The region of the frame fed to the detector (scaled to fit the input, top-left, padded). */
  roi: rect,
  /** COCO class ids kept, strictly ascending. */
  classes: z.array(nat).min(1).refine(ascending, "classes must be strictly ascending"),
  conf: milli,
  /** Suppress a box whose IoU with a kept box exceeds this... */
  nms: milli,
  /** ...or whose area lies this much inside a kept box (nested cab/trailer boxes are one vehicle). */
  contain: milli,
  ort: semver,
  provider: z.literal("cpu"),
  /** ORT intra-op threads: changes float results, so it is part of the recipe. */
  threads: pos,
});

const lineCrossing = z.strictObject({
  kind: z.literal("line_crossing"),
  line: segment,
  /** Hysteresis half-width around the line, in 1e-4 of frame height. */
  band: pos,
  tracker: z.discriminatedUnion("kind", [
    /** Greedy IoU matching; an unmatched detection starts a track with no history. */
    z.strictObject({ kind: z.literal("greedy_iou_v1"), iouMin: milli, maxAgeSamples: pos }),
    /**
     * As v1, plus identity inheritance at birth: an unmatched detection overlapping a live or recently lost
     * (≤ maxAgeSamples) track's last box by IoU ≥ iouMin or containment ≥ contain continues that track's side and
     * counted flag, so a re-boxed or fragmented vehicle cannot count again or in the wrong direction.
     */
    z.strictObject({ kind: z.literal("greedy_iou_v2"), iouMin: milli, maxAgeSamples: pos, contain: milli }),
  ]),
});

const view = z.discriminatedUnion("kind", [
  /** No view check (a feed whose reference view is not yet calibrated). */
  z.strictObject({ kind: z.literal("none") }),
  z.strictObject({
    kind: z.literal("sobel_orientation_v1"),
    /** sha256 of blobs in specs/blobs/. */
    mask: sha256Hex,
    reference: sha256Hex,
    threshold: milli,
  }),
]);

export const SpecV1 = z.strictObject({
  schema: z.literal(1),
  source,
  window,
  decode,
  detector: z.discriminatedUnion("kind", [yolox]),
  metric: z.discriminatedUnion("kind", [lineCrossing]),
  view,
});

export type Spec = z.infer<typeof SpecV1>;
export type EncodedSpec = { spec: Spec; bytes: Uint8Array; hash: string };

/** Validate a spec value and produce its stored bytes and hash. */
export function encodeSpec(value: unknown): EncodedSpec {
  const spec = SpecV1.parse(value);
  const bytes = canonicalBytes(spec);
  return { spec, bytes, hash: toHex(sha256(SPEC_TAG, bytes)) };
}

/** Read a stored spec file: it must be canonical and schema-valid. */
export function decodeSpec(bytes: Uint8Array): EncodedSpec {
  const spec = SpecV1.parse(parseCanonical(bytes));
  return { spec, bytes, hash: toHex(sha256(SPEC_TAG, bytes)) };
}
