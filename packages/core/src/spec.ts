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
import { ascending, frameUnit, milli, nat, pos, semver, sha256Hex } from "./schema";

export const SPEC_TAG = ascii("parallax/spec/v1\n");

/** [x0, y0, x1, y1], non-empty. */
const rect = z
  .tuple([frameUnit, frameUnit, frameUnit, frameUnit])
  .refine(([x0, y0, x1, y1]) => x0 < x1 && y0 < y1, "empty rectangle");
/** [x1, y1, x2, y2], two distinct points. */
const segment = z
  .tuple([frameUnit, frameUnit, frameUnit, frameUnit])
  .refine(([x1, y1, x2, y2]) => x1 !== x2 || y1 !== y2, "degenerate line");

/** The ladder rung; any rendition (itag) carrying this exact H.264 encode satisfies it. */
export const SpecRung = z.strictObject({
  width: pos,
  height: pos,
  fps: pos,
  codec: z.string().regex(/^avc1\.[0-9a-f]{6}$/, "lowercase RFC 6381 avc1 codec"),
});

/**
 * What is read: the platform and the rung, not which stream. The stream is the feed's on-chain source locator (a Round
 * names it), so one spec serves a camera across stream rotations.
 */
const source = z.strictObject({
  platform: z.literal("youtube"),
  rung: SpecRung,
});

const window = z.strictObject({
  lengthS: pos,
  /** Tracking context before and after the window; only crossings timed inside [start, end) count. */
  prerollS: nat,
  postrollS: nat,
});

/** libswscale scaling algorithms (the resize of the ROI to the detector's input). */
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
/** YUV→RGB matrix and range the decoder converts with, regardless of what the stream's metadata says. */
export const COLOR_MATRICES = ["bt601", "bt709"] as const;
export const COLOR_RANGES = ["pc", "tv"] as const;
/** Chroma upsampling filters that change the converted pixels (with accurate rounding). */
export const CHROMA_SCALERS = ["bicubic", "bilinear"] as const;

/**
 * The YUV→BGR conversion, at the stream's resolution. Every field changes the output: on the engine's decode path
 * (ffmpeg 9.0, SIMD off) the chroma filter and full chroma interpolation were measured to have an effect only with
 * accurate rounding, so `fast` rounding has neither; `area` gives the same pixels as `bilinear` and `neighbor` the
 * same as fast rounding, so they are not offered.
 */
const convert = z.discriminatedUnion("rounding", [
  z.strictObject({ rounding: z.literal("fast"), matrix: z.enum(COLOR_MATRICES), range: z.enum(COLOR_RANGES) }),
  z.strictObject({
    rounding: z.literal("accurate"),
    chroma: z.enum(CHROMA_SCALERS),
    fullChromaInterpolation: z.boolean(),
    matrix: z.enum(COLOR_MATRICES),
    range: z.enum(COLOR_RANGES),
  }),
]);

export const SpecDecode = z.strictObject({
  /** ffmpeg major.minor the engine must run. */
  ffmpeg: z.string().regex(/^\d+\.\d+$/, "major.minor"),
  convert,
  /**
   * The ROI's resize to the detector input (BGR to BGR). Only the algorithm: no libswscale flag was measured to
   * change a BGR resize on the engine's decode path.
   */
  resize: z.strictObject({ scaler: z.enum(SCALERS) }),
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
     * As v1, plus side-ambiguity joins (architecture §12 as amended in packages/engine/TRACKER-DECISIONS.md): an
     * unmatched detection overlapping a live or recently lost (≤ maxAgeSamples) track's last box by IoU ≥ iouMin or
     * containment ≥ contain joins that track's vehicle only when its own anchor is inside the band or across the line
     * from that track's known side. Each track keeps its own side; the vehicle counts once. This removes doubles of
     * a long vehicle re-boxed next to the line; same-side doubles remain, and a queued follower overlapping a counted
     * leader can be swallowed.
     */
    z.strictObject({ kind: z.literal("greedy_iou_v2"), iouMin: milli, maxAgeSamples: pos, contain: milli }),
  ]),
});

/**
 * The view check: both kinds always run on the same five pictures of the window (packages/engine/src/view.ts), and the
 * window's view matches iff both match (reading.ts viewMatches). Blobs are named by sha256 in specs/blobs/.
 */
const view = z.strictObject({
  /** Which camera: sobel_orientation_v1 (packages/engine/src/sobel-orientation.ts). */
  identity: z.discriminatedUnion("kind", [
    z.strictObject({
      kind: z.literal("sobel_orientation_v1"),
      mask: sha256Hex,
      reference: sha256Hex,
      threshold: milli,
    }),
  ]),
  /**
   * Pointed the same way: edge_alignment_v1 (packages/engine/src/edge-alignment.ts; its mask is baked into the
   * reference). The engine refuses tolerances outside the kind's ranges.
   */
  aim: z.discriminatedUnion("kind", [
    z.strictObject({
      kind: z.literal("edge_alignment_v1"),
      reference: sha256Hex,
      maxShift: nat,
      maxScale: nat,
      maxRoll: nat,
    }),
  ]),
});

export const SpecV1 = z.strictObject({
  schema: z.literal(1),
  source,
  window,
  decode: SpecDecode,
  detector: z.discriminatedUnion("kind", [yolox]),
  metric: z.discriminatedUnion("kind", [lineCrossing]),
  view,
});

export type Spec = z.infer<typeof SpecV1>;

/** A spec without its view: what is fixed before calibration (calibration/spec-templates.json). */
export const SpecTemplate = SpecV1.omit({ view: true });
export type SpecTemplate = z.infer<typeof SpecTemplate>;
export type EncodedSpec = { spec: Spec; bytes: Uint8Array; hash: string };

/** Validate a spec value and produce its stored bytes and hash. */
export function encodeSpec(value: unknown): EncodedSpec {
  const spec = SpecV1.parse(value);
  const bytes = canonicalBytes(spec);
  return { spec, bytes, hash: toHex(sha256(SPEC_TAG, bytes)) };
}

export const DETECTION_RECIPE_TAG = ascii("parallax/detection-recipe/v1\n");

/**
 * The part of a spec that decides the detector's raw output on a window's footage: which encode is read (the source's
 * platform and rung, not which stream: the footage itself is pinned by the evidence root), the window, the decode and
 * the detector up to its pre-suppression candidates. Not in it: the detector's suppression (nms, contain), the metric
 * and the view, all applied after detection. Detections dumped under one recipe replay under every spec with the same
 * recipe (keyed by detectionRecipeHash); a new detector field is in the recipe unless it is excluded here.
 */
export function detectionRecipe(spec: SpecTemplate) {
  const { nms, contain, ...detector } = spec.detector;
  return {
    source: { platform: spec.source.platform, rung: spec.source.rung },
    window: spec.window,
    decode: spec.decode,
    detector,
  };
}
export type DetectionRecipe = ReturnType<typeof detectionRecipe>;

/** sha256("parallax/detection-recipe/v1\n" || JCS(detectionRecipe(spec))), lowercase hex. */
export const detectionRecipeHash = (spec: SpecTemplate): string =>
  toHex(sha256(DETECTION_RECIPE_TAG, canonicalBytes(detectionRecipe(spec))));

/**
 * Specs registered on-chain that this schema cannot read: they were written for an earlier one. They stay in specs/
 * under their hash, as registered, and decodeSpec refuses them by name (SupersededSpec) rather than as invalid.
 */
export const SUPERSEDED_SPECS: Readonly<Record<string, string>> = {
  b779fb27da5a7549d95ae757676e9dfdab1560cc8adb028b2b0351cee5df7f76:
    "the Tokyo (Yasukuni) spec the live feed was registered with, written for the schema before tracker kinds, " +
    "the explicit YUV->BGR conversion (decode.scaler and scalerFlags, a tracker without a kind), the stream named " +
    "by the feed rather than the spec (source.video) and the view's identity and aim checks; its successor is the " +
    "tokyo-yasukuni spec of packages/engine/calibration/specs.lock.json",
};

/** A spec in SUPERSEDED_SPECS: valid when registered, unreadable by this schema. */
export class SupersededSpec extends Error {
  override name = "SupersededSpec";
}

/** Read a stored spec file: it must be canonical and schema-valid, and not superseded. */
export function decodeSpec(bytes: Uint8Array): EncodedSpec {
  const hash = toHex(sha256(SPEC_TAG, bytes));
  const why = SUPERSEDED_SPECS[hash];
  if (why !== undefined) throw new SupersededSpec(`spec ${hash} is superseded: ${why}`);
  const spec = SpecV1.parse(parseCanonical(bytes));
  return { spec, bytes, hash };
}
