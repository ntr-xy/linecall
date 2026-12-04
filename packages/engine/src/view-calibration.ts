// The calibration rules of sobel_orientation_v1 (packages/engine/TRACKER-DECISIONS.md, "view calibration protocol",
// declared before any calibration score): the held-out refusal, the mask rule, leave-one-window-out scoring, the
// threshold rule, and the declared negatives' picture transforms and synthetic pictures. Pure and integer-only; the
// decoding and the report are scripts/calibrate-view.ts. The kind itself (features, buildReference, scoring, blobs) is
// sobel-orientation.ts and is only called here.

import {
  BINS,
  buildReference,
  CELLS,
  CELLS_X,
  CELLS_Y,
  frameScore,
  median,
  MIN_MASK_CELLS,
  VIEW_FRAMES,
  type CellHistograms,
  type Mask,
} from "./sobel-orientation";

// ---------------------------------------------------------------------------------------------------------------
// Held-out data

/** An input calibration may never read: a held-out capture. */
export class HeldOutRefusal extends Error {
  override name = "HeldOutRefusal";
}

/**
 * Refuses (HeldOutRefusal) a path any component of which mentions `heldout` (capture directories are
 * `<session>@<itag>[+<tag>]`; held-out windows are tagged `heldout`). By name only: call it before touching the path.
 */
export function refuseHeldOut(path: string): void {
  if (path.split(/[\\/]/).some((part) => part.toLowerCase().includes("heldout")))
    throw new HeldOutRefusal(`${path} is a held-out capture: calibration never reads it`);
}

// ---------------------------------------------------------------------------------------------------------------
// Statistics

/** The lower median: element floor((n - 1) / 2) of the ascending order (the median for an odd count). */
export function lowerMedian(xs: readonly number[]): number {
  if (xs.length === 0) throw new Error("an empty list has no median");
  return [...xs].sort((a, b) => a - b)[Math.floor((xs.length - 1) / 2)]!;
}

const hasEdges = (h: CellHistograms, c: number) => {
  for (let b = 0; b < BINS; b++) if (h[c * BINS + b] !== 0) return true;
  return false;
};

/** A cell's similarity between a frame and a reference: Σ_b min, 0..Q (0 when the frame has no edges there). */
export function cellSimilarity(frame: CellHistograms, reference: CellHistograms, c: number): number {
  let common = 0;
  for (let b = 0; b < BINS; b++) common += Math.min(frame[c * BINS + b]!, reference[c * BINS + b]!);
  return common;
}

// ---------------------------------------------------------------------------------------------------------------
// The mask rule and leave-one-window-out

export type MaskStats = {
  mask: Mask;
  /** Cells with edges in the reference (in a strict majority of the frames). */
  edged: number;
  /** Per cell, the lower median over the frames of its similarity to the reference; null for a cell without edges. */
  stability: (number | null)[];
  /** The lower median of the edged cells' stability: a cell is in the mask iff its stability is at least this. */
  cutoff: number | null;
};

/**
 * The mask rule: a cell is in the mask iff the reference has edges there (it has edges in a strict majority of
 * `frames`, buildReference) and its stability (the lower median over `frames` of its similarity to the reference) is
 * at least the lower median of the stability of every such cell.
 */
export function maskRule(frames: readonly CellHistograms[], reference: CellHistograms): MaskStats {
  if (frames.length === 0) throw new Error("a mask needs frames");
  const stability = Array.from({ length: CELLS }, (_, c) =>
    hasEdges(reference, c) ? lowerMedian(frames.map((f) => cellSimilarity(f, reference, c))) : null,
  );
  const present = stability.filter((s): s is number => s !== null);
  const cutoff = present.length ? lowerMedian(present) : null;
  const mask = stability.map((s) => s !== null && s >= cutoff!);
  return { mask, edged: present.length, stability, cutoff };
}

export const maskCells = (mask: Mask) => mask.filter(Boolean).length;

/** A window's score: the median of its frames' scores (the kind's aggregation), and those scores. */
export function windowScore(
  frames: readonly CellHistograms[],
  reference: CellHistograms,
  mask: Mask,
): { score: number; frames: number[] } {
  const scores = frames.map((f) => frameScore(f, reference, mask));
  return { score: median(scores), frames: scores };
}

/** A reference and its mask (rule 4), built from the frames of `windows`. */
export function calibrate(windows: readonly (readonly CellHistograms[])[]): MaskStats & { reference: CellHistograms } {
  const frames = windows.flat();
  const reference = buildReference(frames);
  return { reference, ...maskRule(frames, reference) };
}

export type LeaveOneOut = { score: number; frames: number[]; maskCells: number };

/**
 * Each window's generalization score: its window score against the reference and mask built from all the OTHER
 * windows. At least two windows.
 */
export function leaveOneOut(windows: readonly (readonly CellHistograms[])[]): LeaveOneOut[] {
  if (windows.length < 2) throw new Error(`leave-one-window-out needs at least 2 windows, not ${windows.length}`);
  return windows.map((own, i) => {
    const { reference, mask } = calibrate(windows.filter((_, j) => j !== i));
    return { ...windowScore(own, reference, mask), maskCells: maskCells(mask) };
  });
}

// ---------------------------------------------------------------------------------------------------------------
// The threshold rule

/** The margin a camera's positives must keep over its required negatives, milli. */
export const MIN_MARGIN = 100;

export type Verdict =
  | { verdict: "pass"; p: number; n: number; margin: number; threshold: number }
  | { verdict: "insufficient"; p: number; n: number; margin: number; why: string };

/**
 * P = the least generalization score, N = the greatest required-negative score. Pass iff P - N ≥ MIN_MARGIN and the
 * final mask has at least MIN_MASK_CELLS cells; the threshold is then floor((P + N) / 2).
 */
export function thresholdRule(positives: readonly number[], negatives: readonly number[], finalMaskCells: number) {
  if (!positives.length || !negatives.length) throw new Error("the threshold rule needs positives and negatives");
  const p = Math.min(...positives);
  const n = Math.max(...negatives);
  const margin = p - n;
  const verdict: Verdict =
    margin < MIN_MARGIN
      ? { verdict: "insufficient", p, n, margin, why: `margin ${margin} < ${MIN_MARGIN}` }
      : finalMaskCells < MIN_MASK_CELLS
        ? { verdict: "insufficient", p, n, margin, why: `final mask ${finalMaskCells} cells < ${MIN_MASK_CELLS}` }
        : { verdict: "pass", p, n, margin, threshold: Math.floor((p + n) / 2) };
  return verdict;
}

/** The mask as a 16×9 picture, `#` in and `.` out, one row a line. */
export function maskPicture(mask: Mask): string {
  return Array.from({ length: CELLS_Y }, (_, r) =>
    Array.from({ length: CELLS_X }, (_, c) => (mask[r * CELLS_X + c] ? "#" : ".")).join(""),
  ).join("\n");
}

// ---------------------------------------------------------------------------------------------------------------
// Transforms of a luma plane (w × h, row-major)

export type Picture = { luma: Uint8Array; width: number; height: number };
export type Transform = { name: string; apply: (p: Picture) => Uint8Array };

const clamp = (v: number, hi: number) => (v < 0 ? 0 : v > hi ? hi : v);

/** The picture's content moved by (dx, dy) pixels (+x right, +y down); vacated pixels repeat the nearest edge pixel. */
export function translate({ luma, width: w, height: h }: Picture, dx: number, dy: number): Uint8Array {
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const sy = clamp(y - dy, h - 1);
    for (let x = 0; x < w; x++) out[y * w + x] = luma[sy * w + clamp(x - dx, w - 1)]!;
  }
  return out;
}

/** The source coordinate of output pixel `x` of an n/d zoom about the centre of `size` pixels (nearest). */
export const zoomSource = (x: number, size: number, n: number, d: number) =>
  Math.floor((size * n + (2 * x + 1 - size) * d) / (2 * n));

/** The picture zoomed by n/d (> 1) about its centre, nearest neighbour. */
export function zoom({ luma, width: w, height: h }: Picture, n: number, d: number): Uint8Array {
  if (!(Number.isInteger(n) && Number.isInteger(d) && n > d && d > 0)) throw new Error(`zoom ${n}/${d} is not > 1`);
  const xs = Array.from({ length: w }, (_, x) => zoomSource(x, w, n, d));
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const sy = zoomSource(y, h, n, d);
    for (let x = 0; x < w; x++) out[y * w + x] = luma[sy * w + xs[x]!]!;
  }
  return out;
}

/** The picture mirrored left to right. */
export function mirror({ luma, width: w, height: h }: Picture): Uint8Array {
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) out[y * w + x] = luma[y * w + (w - 1 - x)]!;
  return out;
}

const shifts = (d: number): Transform[] =>
  (
    [
      ["right", d, 0],
      ["left", -d, 0],
      ["down", 0, d],
      ["up", 0, -d],
    ] as const
  ).map(([dir, dx, dy]) => ({ name: `shift ${d} px ${dir}`, apply: (p: Picture) => translate(p, dx, dy) }));

/** Transforms whose every window must fail (protocol rule 5b). */
export const REQUIRED_TRANSFORMS: readonly Transform[] = [
  ...shifts(64),
  { name: "zoom 1.25x", apply: (p) => zoom(p, 5, 4) },
  { name: "mirror", apply: mirror },
];

/** Transforms reported, not required to fail. */
export const REPORTED_TRANSFORMS: readonly Transform[] = [
  ...shifts(16),
  ...shifts(32),
  ...shifts(48),
  { name: "zoom 1.1x", apply: (p) => zoom(p, 11, 10) },
];

// ---------------------------------------------------------------------------------------------------------------
// Synthetic pictures

/** xorshift32 from a non-zero seed: each call the next state, 1..2^32 - 1. */
export function xorshift32(seed: number): () => number {
  let s = seed >>> 0;
  if (s === 0) throw new Error("xorshift32 needs a non-zero seed");
  return () => {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s;
  };
}

/** A random level 0..255: the state's top byte. */
const level = (next: () => number) => next() >>> 24;

export const uniform = (w: number, h: number, v: number) => new Uint8Array(w * h).fill(v);

/** Every pixel an independent random level. */
export function pixelNoise(w: number, h: number, seed: number): Uint8Array {
  const next = xorshift32(seed);
  return Uint8Array.from({ length: w * h }, () => level(next));
}

/** size × size blocks from the top-left, each one random level (row-major draws). */
export function blockTexture(w: number, h: number, size: number, seed: number): Uint8Array {
  const next = xorshift32(seed);
  const bw = Math.ceil(w / size);
  const levels = Uint8Array.from({ length: bw * Math.ceil(h / size) }, () => level(next));
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) out[y * w + x] = levels[Math.floor(y / size) * bw + Math.floor(x / size)]!;
  return out;
}

/** size × size squares, black at the top-left, alternating with white (255). */
export function checkerboard(w: number, h: number, size: number): Uint8Array {
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) out[y * w + x] = (Math.floor(x / size) + Math.floor(y / size)) % 2 ? 255 : 0;
  return out;
}

export type Synthetic = { name: string; frames: (w: number, h: number) => Uint8Array[] };

/** VIEW_FRAMES frames each; frame k of a random picture is seeded 1000 × (its index here + 1) + k + 1. */
export const SYNTHETICS: readonly Synthetic[] = (
  [
    ["uniform grey 128", (w, h) => uniform(w, h, 128)],
    ["black", (w, h) => uniform(w, h, 0)],
    ["pixel noise", (w, h, seed) => pixelNoise(w, h, seed)],
    ["8 px blocks", (w, h, seed) => blockTexture(w, h, 8, seed)],
    ["16 px blocks", (w, h, seed) => blockTexture(w, h, 16, seed)],
    ["16 px checkerboard", (w, h) => checkerboard(w, h, 16)],
  ] as const satisfies readonly (readonly [string, (w: number, h: number, seed: number) => Uint8Array])[]
).map(([name, make], i) => ({
  name,
  frames: (w: number, h: number) => Array.from({ length: VIEW_FRAMES }, (_, k) => make(w, h, 1000 * (i + 1) + k + 1)),
}));
