// The calibration rules of the view check's two kinds (packages/engine/TRACKER-DECISIONS.md, "view calibration
// protocol" and its amendment "identity and aim, after the split", each declared before any score under it): the
// held-out refusal by name, the manifest and its declared negatives, overlay rectangles, identity's mask rule,
// leave-one-window-out scoring and threshold rule (sobel_orientation_v1), aim's appearance groups by sun elevation, its
// leave-one-out references, tolerances and pass rule (edge_alignment_v1), each check's policy of required and reported
// negatives, and the negatives' picture transforms and synthetic pictures. Pure: reading captures is
// view-calibration-input.ts, the report view-calibration-report.ts, the run scripts/calibrate-view.ts. The kinds
// themselves (sobel-orientation.ts, edge-alignment.ts) are only called here. Integer arithmetic wherever a result feeds
// a kind; the sun's elevation (IEEE doubles) only decides how frames are grouped.

import { z } from "zod";
import {
  aim,
  AGREE_PERMILLE,
  AGREE_SHIFT,
  aimMatches,
  buildAimReference,
  type AimFit,
  type AimResult,
  type AimTolerance,
  type EdgeMap,
} from "./edge-alignment";
import {
  BINS,
  buildReference,
  CELL,
  CELLS,
  CELLS_X,
  CELLS_Y,
  frameScore,
  GRID_H,
  GRID_W,
  boxSide,
  lowerMedian,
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

/**
 * A reference and its mask, built from the frames of `windows`: the mask rule (rule 4), then the `excluded` cells (the
 * camera's overlay cells) removed. The cutoff is the mask rule's, computed before the removal.
 */
export function calibrate(
  windows: readonly (readonly CellHistograms[])[],
  excluded: Mask,
): MaskStats & { reference: CellHistograms } {
  if (excluded.length !== CELLS) throw new Error(`an excluded set has ${CELLS} cells, not ${excluded.length}`);
  const frames = windows.flat();
  const reference = buildReference(frames);
  const stats = maskRule(frames, reference);
  return { reference, ...stats, mask: stats.mask.map((m, c) => m && !excluded[c]) };
}

export type LeaveOneOut = { score: number; frames: number[]; maskCells: number };

/**
 * Each window's generalization score: its window score against the reference and mask built (calibrate, the same
 * `excluded` cells) from all the OTHER windows. At least two windows.
 */
export function leaveOneOut(windows: readonly (readonly CellHistograms[])[], excluded: Mask): LeaveOneOut[] {
  if (windows.length < 2) throw new Error(`leave-one-window-out needs at least 2 windows, not ${windows.length}`);
  return windows.map((own, i) => {
    const { reference, mask } = calibrate(
      windows.filter((_, j) => j !== i),
      excluded,
    );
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

/**
 * Fixed-point roll constants (c, s) = (round(65536 cos θ), round(65536 sin θ)) for the declared angles, written as
 * integers so that no platform's trigonometry reaches a negative (a test checks them against Math.cos and Math.sin).
 */
export const ROLL_CONSTANTS: Readonly<Record<number, readonly [number, number]>> = {
  2: [65496, 2287],
  5: [65287, 5712],
};
const ONE = 65536;
const rollMaps = new Map<string, Int32Array>();

/**
 * For each output pixel of a w × h picture rolled by the angle with fixed-point cosine c and sine s about its centre
 * (clockwise on screen for s > 0, edge_alignment_v1's sign), the source pixel's index: with u = 2x + 1 - w and
 * v = 2y + 1 - h, source x = floor((c·u + s·v + 65536·w) / 131072), source y = floor((-s·u + c·v + 65536·h) / 131072),
 * each clamped to the picture (vacated pixels repeat the nearest edge pixel). Computed once per size and angle.
 */
export function rollMap(w: number, h: number, c: number, s: number): Int32Array {
  const key = `${w}x${h}:${c},${s}`;
  const cached = rollMaps.get(key);
  if (cached) return cached;
  const map = new Int32Array(w * h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const [u, v] = [2 * x + 1 - w, 2 * y + 1 - h];
      const sx = clamp(Math.floor((c * u + s * v + ONE * w) / (2 * ONE)), w - 1);
      const sy = clamp(Math.floor((-s * u + c * v + ONE * h) / (2 * ONE)), h - 1);
      map[y * w + x] = sy * w + sx;
    }
  rollMaps.set(key, map);
  return map;
}

/** The picture rolled by a declared angle (ROLL_CONSTANTS) in degrees, + clockwise on screen (y down). */
export function roll({ luma, width: w, height: h }: Picture, degrees: number): Uint8Array {
  const k = ROLL_CONSTANTS[Math.abs(degrees)];
  if (!k) throw new Error(`no declared roll of ${degrees} degrees`);
  const map = rollMap(w, h, k[0], degrees < 0 ? -k[1] : k[1]);
  return Uint8Array.from(map, (i) => luma[i]!);
}

// ---------------------------------------------------------------------------------------------------------------
// Overlay rectangles

/** A burned-in overlay (title, clock, weather), in grid pixels of the 160×90 grid, with what it is. */
export type Overlay = { x: number; y: number; w: number; h: number; what: string };

export const OverlayJson = z.strictObject({
  x: z.int().min(0),
  y: z.int().min(0),
  w: z.int().min(1),
  h: z.int().min(1),
  what: z.string().min(1),
});

function checkOverlay(o: Overlay): void {
  if (!OverlayJson.safeParse(o).success || o.x + o.w > GRID_W || o.y + o.h > GRID_H)
    throw new Error(`overlay ${JSON.stringify(o)} is not a rectangle of the ${GRID_W}x${GRID_H} grid`);
}

/** The overlay cells: a cell is one iff it shares at least one grid pixel with an overlay rectangle. */
export function overlayCells(overlays: readonly Overlay[]): boolean[] {
  overlays.forEach(checkOverlay);
  return Array.from({ length: CELLS }, (_, c) => {
    const [cx, cy] = [(c % CELLS_X) * CELL, Math.floor(c / CELLS_X) * CELL];
    return overlays.some((o) => o.x < cx + CELL && cx < o.x + o.w && o.y < cy + CELL && cy < o.y + o.h);
  });
}

/** Aim's mask: every cell but the overlay cells. */
export const aimMask = (overlays: readonly Overlay[]): Mask => overlayCells(overlays).map((o) => !o);

/**
 * `transformed` with the overlay rectangles copied back from `original` unshifted: grid pixel (gx, gy) is pixels
 * [gx·b, (gx+1)·b) × [gy·b, (gy+1)·b) of a 160b × 90b picture.
 */
export function pasteOverlays(original: Picture, transformed: Uint8Array, overlays: readonly Overlay[]): Uint8Array {
  const { luma, width: w, height: h } = original;
  const b = boxSide(w, h);
  if (b === null) throw new Error(`a ${w}x${h} picture is not ${GRID_W}b x ${GRID_H}b`);
  if (transformed.length !== w * h) throw new Error(`${transformed.length} bytes is not a ${w}x${h} picture`);
  overlays.forEach(checkOverlay);
  const out = transformed.slice();
  for (const o of overlays)
    for (let y = o.y * b; y < (o.y + o.h) * b; y++)
      out.set(luma.subarray(y * w + o.x * b, y * w + (o.x + o.w) * b), y * w + o.x * b);
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// The declared transforms: each turns a window's five pictures into a negative window

/** A positive window's pictures (luma planes, w × h) and its camera's overlay rectangles. */
export type WindowPictures = {
  pictures: readonly Uint8Array[];
  width: number;
  height: number;
  overlays: readonly Overlay[];
};
export type Transform = { name: string; apply: (w: WindowPictures) => Uint8Array[] };

const eachPicture =
  (f: (p: Picture, overlays: readonly Overlay[]) => Uint8Array) =>
  ({ pictures, width, height, overlays }: WindowPictures) =>
    pictures.map((luma) => f({ luma, width, height }, overlays));

/** The four directions of a translation, content moving right, left, down, up (+x right, +y down). */
export const DIRECTIONS = [
  ["right", 1, 0],
  ["left", -1, 0],
  ["down", 0, 1],
  ["up", 0, -1],
] as const;

const shifts = (d: number): Transform[] =>
  DIRECTIONS.map(([dir, ux, uy]) => ({
    name: `shift ${d} px ${dir}`,
    apply: eachPicture((p) => translate(p, ux * d, uy * d)),
  }));

/** The first picture of a window that a mid-window re-aim moves (pictures 4 and 5 of 5). */
export const REAIM_FROM = 3;

/** Pictures 1–3 as they are and pictures 4–5 translated by d px: a camera re-aimed between its third and fourth. */
const reaims = (d: number): Transform[] =>
  DIRECTIONS.map(([dir, ux, uy]) => ({
    name: `re-aim mid-window ${d} px ${dir}`,
    apply: ({ pictures, width, height }) => {
      if (pictures.length !== VIEW_FRAMES)
        throw new Error(`a window has ${VIEW_FRAMES} pictures, not ${pictures.length}`);
      return pictures.map((luma, i) => (i < REAIM_FROM ? luma : translate({ luma, width, height }, ux * d, uy * d)));
    },
  }));

/** Each picture translated by d px, then the camera's overlay rectangles copied back unshifted (M2). */
const overlayShifts = (d: number): Transform[] =>
  DIRECTIONS.map(([dir, ux, uy]) => ({
    name: `overlay-preserving shift ${d} px ${dir}`,
    apply: eachPicture((p, overlays) => pasteOverlays(p, translate(p, ux * d, uy * d), overlays)),
  }));

const rolls = (deg: number): Transform[] =>
  [deg, -deg].map((d) => ({ name: `roll ${d > 0 ? "+" : ""}${d} deg`, apply: eachPicture((p) => roll(p, d)) }));

/** Every declared transform; a check's policy (below) says which it requires to fail and which it reports. */
export const TRANSFORMS: readonly Transform[] = [
  ...shifts(16),
  ...shifts(32),
  ...shifts(48),
  ...shifts(64),
  { name: "zoom 1.1x", apply: eachPicture((p) => zoom(p, 11, 10)) },
  { name: "zoom 1.25x", apply: eachPicture((p) => zoom(p, 5, 4)) },
  ...rolls(2),
  ...rolls(5),
  { name: "mirror", apply: eachPicture(mirror) },
  ...reaims(64),
  ...reaims(160),
  ...overlayShifts(64),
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

// ---------------------------------------------------------------------------------------------------------------
// Appearance groups: the sun's elevation

/**
 * The sun's geometric elevation in degrees (no refraction) at `utcMs` and latitude/longitude (degrees, north and east
 * positive): NOAA Global Monitoring Laboratory, "General Solar Position Calculations" (the Spencer Fourier series), in
 * IEEE double precision, exactly as declared (TRACKER-DECISIONS.md, appearance-specific references). Good to about
 * 0.2°. It only decides how a reference's frames are grouped; the reference blob is pinned by its sha256.
 */
export function sunElevation(latitude: number, longitude: number, utcMs: number): number {
  const t = new Date(utcMs);
  const year = t.getUTCFullYear();
  const days = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 366 : 365;
  const midnight = Date.UTC(year, t.getUTCMonth(), t.getUTCDate());
  const dayOfYear = (midnight - Date.UTC(year, 0, 1)) / 86_400_000 + 1;
  const minutes = (utcMs - midnight) / 60_000;
  const g = ((2 * Math.PI) / days) * (dayOfYear - 1 + (minutes / 60 - 12) / 24);
  const eqTime =
    229.18 *
    (0.000075 +
      0.001868 * Math.cos(g) -
      0.032077 * Math.sin(g) -
      0.014615 * Math.cos(2 * g) -
      0.040849 * Math.sin(2 * g));
  const decl =
    0.006918 -
    0.399912 * Math.cos(g) +
    0.070257 * Math.sin(g) -
    0.006758 * Math.cos(2 * g) +
    0.000907 * Math.sin(2 * g) -
    0.002697 * Math.cos(3 * g) +
    0.00148 * Math.sin(3 * g);
  const hourAngle = ((minutes + eqTime + 4 * longitude) / 4 - 180) * (Math.PI / 180);
  const phi = latitude * (Math.PI / 180);
  const cosZenith = Math.sin(phi) * Math.sin(decl) + Math.cos(phi) * Math.cos(decl) * Math.cos(hourAngle);
  return 90 - Math.acos(Math.min(1, Math.max(-1, cosZenith))) * (180 / Math.PI);
}

/** The appearance groups, in the reference's order. */
export const APPEARANCES = ["day", "twilight", "night"] as const;
export type Appearance = (typeof APPEARANCES)[number];

/** day > 0°, twilight -6°..0° (both ends included), night < -6°. */
export const appearanceOf = (elevation: number): Appearance =>
  elevation > 0 ? "day" : elevation >= -6 ? "twilight" : "night";

/** Is an elevation within 0.5° of a group boundary (reported, still grouped by its value)? */
export const nearBoundary = (elevation: number) => Math.abs(elevation) <= 0.5 || Math.abs(elevation + 6) <= 0.5;

/** The midpoint of a window span, ms (whole ms, rounded down). */
export const midpoint = (span: { startMs: number; endMs: number }) => Math.floor((span.startMs + span.endMs) / 2);

// ---------------------------------------------------------------------------------------------------------------
// Aim: the reference, leave-one-window-out, the negatives' evaluations and the pass rule

/** Aim's tolerances, fixed by the measurement's resolution: twice the agreement step of measured frames. */
export const AIM_TOLERANCE: AimTolerance = {
  maxShift: 2 * AGREE_SHIFT,
  maxScale: 2 * AGREE_PERMILLE,
  maxRoll: 2 * AGREE_PERMILLE,
};

/** A positive window for aim: its appearance and its pictures' edge maps. */
export type AimWindow = { appearance: Appearance; maps: readonly EdgeMap[] };

/**
 * The reference of `windows` (all but the one at `except`, if given): one map per non-empty appearance group in the
 * order day, twilight, night, built by edge_alignment_v1's buildAimReference over `mask`. Returns the maps' appearances
 * too. `noSibling`: the excepted window's own group has no other window (it is then measured against the others).
 */
export function aimReference(
  windows: readonly AimWindow[],
  mask: Mask,
  except?: number,
): { appearances: Appearance[]; reference: EdgeMap[]; noSibling: boolean } {
  const kept = windows.filter((_, i) => i !== except);
  if (kept.length === 0) throw new Error("an aim reference needs at least one window");
  const appearances = APPEARANCES.filter((a) => kept.some((w) => w.appearance === a));
  const groups = appearances.map((a) => kept.filter((w) => w.appearance === a).flatMap((w) => w.maps));
  const noSibling = except !== undefined && !appearances.includes(windows[except]!.appearance);
  return { appearances, reference: buildAimReference(groups, mask), noSibling };
}

/** One evaluation of a window's aim: against one map alone, or the whole reference under the kind's map selection. */
export type AimEvaluation = { against: string; result: AimResult; matches: boolean };

/**
 * A window's pictures evaluated against every map of `reference` on its own (the kind with that single map as its
 * reference) and against the whole reference under the kind's own map selection (L1), last.
 */
export function evaluateAim(
  w: { pictures: readonly Uint8Array[]; width: number; height: number },
  reference: readonly EdgeMap[],
  appearances: readonly Appearance[],
  tolerance: AimTolerance,
): AimEvaluation[] {
  const run = (against: string, maps: readonly EdgeMap[]) => {
    const result = aim(w.pictures, w.width, w.height, maps);
    return { against, result, matches: aimMatches(result, tolerance) };
  };
  return [...reference.map((map, k) => run(`map ${k} (${appearances[k]})`, [map])), run("selection", reference)];
}

export type AimVerdict = {
  verdict: "pass" | "fail";
  /** Every reason the rule fails (empty on a pass). */
  failures: string[];
  /** Positive windows measured (under the kind's selection) of all, and their frames measured against the chosen map. */
  availability: { windows: number; of: number; frames: number; ofFrames: number };
};

/**
 * Aim's pass rule: the final reference is one the engine accepts (`referenceRefusal` null), every required negative
 * is unmatched in every evaluation, and every positive window (leave one out) is measured within the tolerance.
 */
export function aimRule(
  referenceRefusal: string | null,
  positives: readonly { name: string; result: AimResult; matches: boolean }[],
  required: readonly { name: string; evaluations: readonly AimEvaluation[] }[],
): AimVerdict {
  if (!positives.length || !required.length) throw new Error("the aim rule needs positives and required negatives");
  const failures: string[] = [];
  if (referenceRefusal !== null) failures.push(`final reference refused: ${referenceRefusal}`);
  for (const p of positives)
    if (!p.matches)
      failures.push(
        `positive ${p.name}: ${p.result.fit ? `outside tolerance ${fitText(p.result.fit)}` : "unmeasured"}`,
      );
  for (const n of required)
    for (const e of n.evaluations)
      if (e.matches)
        failures.push(`required negative ${n.name} matches against ${e.against}: ${fitText(e.result.fit!)}`);
  return {
    verdict: failures.length ? "fail" : "pass",
    failures,
    availability: {
      windows: positives.filter((p) => p.result.fit !== null).length,
      of: positives.length,
      frames: positives.reduce((t, p) => t + p.result.measuredFrames, 0),
      ofFrames: positives.reduce((t, p) => t + p.result.validRegions.length, 0),
    },
  };
}

/** A fit as "(tx, ty, scale ‰, roll ‰)". */
export const fitText = (f: AimFit | null) =>
  f ? `(${f.tx}, ${f.ty}, ${f.scalePermille}, ${f.rollPermille})` : "unmeasured";

// ---------------------------------------------------------------------------------------------------------------
// Each check's policy (F5)

/** The negatives of the other cameras: every listed one, and each other target camera's positives. */
export const OTHER_CAMERAS = "other cameras";

export type CheckPolicy = {
  check: "identity" | "aim";
  kind: "sobel_orientation_v1" | "edge_alignment_v1";
  /** Negatives by name: OTHER_CAMERAS, a TRANSFORMS name or a SYNTHETICS name. */
  required: readonly string[];
  reported: readonly string[];
  rule: string;
};

const names = (ts: readonly { name: string }[], test: (n: string) => boolean) => ts.map((t) => t.name).filter(test);

export const IDENTITY_POLICY: CheckPolicy = {
  check: "identity",
  kind: "sobel_orientation_v1",
  required: [OTHER_CAMERAS, "mirror", ...SYNTHETICS.map((s) => s.name)],
  reported: names(TRANSFORMS, (n) => /^(shift|zoom|roll) /.test(n)),
  rule:
    "P = the least leave-one-window-out score over all positives, N = the greatest required-negative window score; " +
    `pass iff P - N >= ${MIN_MARGIN} and the final mask (overlay cells removed) has >= ${MIN_MASK_CELLS} cells; ` +
    "threshold = floor((P + N) / 2).",
};

export const AIM_POLICY: CheckPolicy = {
  check: "aim",
  kind: "edge_alignment_v1",
  required: [
    OTHER_CAMERAS,
    ...names(TRANSFORMS, (n) => /^(shift 64 px|zoom 1\.25x|roll [+-]5 |re-aim mid-window|overlay-preserving)/.test(n)),
  ],
  reported: names(TRANSFORMS, (n) => /^(shift (16|32|48) px|zoom 1\.1x|roll [+-]2 )/.test(n)),
  rule:
    `tolerance maxShift ${AIM_TOLERANCE.maxShift}, maxScale ${AIM_TOLERANCE.maxScale}, maxRoll ` +
    `${AIM_TOLERANCE.maxRoll}; pass iff the final reference passes checkAim, every required negative is unmeasured ` +
    "or outside the tolerance against every map alone and under the kind's map selection, and every positive window " +
    "(leave one out: its group's map rebuilt without it) is measured within the tolerance.",
};

// ---------------------------------------------------------------------------------------------------------------
// The manifest and the declared negatives (F2)

export const Manifest = z.strictObject({
  status: z.enum(["provisional", "final"]),
  /** The spec whose decode recipe and rung the windows are read with. */
  spec: z.string().min(1),
  cameras: z
    .array(
      z.strictObject({
        name: z.string().min(1),
        video: z.string().min(1),
        zone: z.string().min(1),
        utcOffsetMinutes: z.int(),
        location: z.strictObject({ lat: z.number().min(-90).max(90), lon: z.number().min(-180).max(180) }),
        overlays: z.array(OverlayJson),
        positives: z.array(z.string().min(1)).min(2),
      }),
    )
    .min(1),
  otherCameras: z.array(
    z.strictObject({
      path: z.string().min(1),
      note: z.string(),
      /** The video id of the target camera this capture shows under another id: reported for it, required for others. */
      sameCameraAs: z.string().min(1).optional(),
    }),
  ),
});
export type Manifest = z.infer<typeof Manifest>;

/** A manifest the declared protocol does not allow. */
export class ManifestRefusal extends Error {
  override name = "ManifestRefusal";
}

/** The target cameras, by video id. */
export const DECLARED_TARGETS = ["ErHJBXTmm2Q", "3MUS7A8OTXo"] as const;

/** The declared other-camera negatives: a capture `<video>/<window start>/<label>` or a loose `<video>.ts`. */
export const DECLARED_OTHER_CAMERAS: readonly { video: string; capture?: string; sameCameraAs?: string }[] = [
  { video: "ZxCeWQ3Lcig", capture: "2026-12-03T20:39:55.000Z/C@95+roll2" },
  { video: "ZxCeWQ3Lcig", capture: "2026-12-03T22:48:00.000Z/C@95" },
  { video: "ZxCeWQ3Lcig", capture: "2026-12-03T23:37:00.000Z/A@232" },
  { video: "exkU6Rjn0vM", capture: "2026-12-03T22:48:00.000Z/C@95" },
  { video: "YALaT1P39xs", capture: "2026-12-04T16:43:00.000Z/C@95+probe" },
  { video: "B_waF26In9o", capture: "2026-12-04T16:43:00.000Z/C@95+probe" },
  ...["1EiC9bvVGnk", "AQMaw6OAeHY", "CXYr04BWvmc", "GYEdeLtxz6c", "YALaT1P39xs", "dMufmNEwXRc", "eSWxGOZLgCU"].map(
    (video) => ({ video }),
  ),
  { video: "DoUOrTJbIu4", sameCameraAs: "3MUS7A8OTXo" },
  { video: "sTF-6_xinUU" },
];

const parts = (path: string) => path.split(/[\\/]/).filter(Boolean);

/** Does a manifest path name the declared negative? */
export function namesDeclared(path: string, d: (typeof DECLARED_OTHER_CAMERAS)[number]): boolean {
  const p = parts(path);
  return d.capture === undefined ? p.at(-1) === `${d.video}.ts` : p.slice(-3).join("/") === `${d.video}/${d.capture}`;
}

/**
 * Refuses (ManifestRefusal) a manifest whose target cameras are not exactly the declared ones, which leaves out a
 * declared other-camera negative or attributes one otherwise than declared, or whose entry claims to be a target
 * camera that is not in the manifest.
 */
export function checkDeclared(manifest: Manifest): void {
  const videos = manifest.cameras.map((c) => c.video);
  if (videos.length !== DECLARED_TARGETS.length || DECLARED_TARGETS.some((v) => !videos.includes(v)))
    throw new ManifestRefusal(`the target cameras are ${DECLARED_TARGETS.join(", ")}, not ${videos.join(", ")}`);
  for (const d of DECLARED_OTHER_CAMERAS) {
    const entries = manifest.otherCameras.filter((o) => namesDeclared(o.path, d));
    const what = d.capture ? `${d.video} ${d.capture}` : `${d.video}.ts`;
    if (entries.length === 0) throw new ManifestRefusal(`the declared negative ${what} is not in the manifest`);
    for (const e of entries)
      if (e.sameCameraAs !== d.sameCameraAs)
        throw new ManifestRefusal(
          `the declared negative ${what} is ${d.sameCameraAs ? `the camera ${d.sameCameraAs}` : "another camera"}, ` +
            `not ${e.sameCameraAs ? `the camera ${e.sameCameraAs}` : "another camera"}`,
        );
  }
  for (const o of manifest.otherCameras)
    if (o.sameCameraAs !== undefined && !videos.includes(o.sameCameraAs))
      throw new ManifestRefusal(`${o.path} claims to be ${o.sameCameraAs}, which is not a target camera here`);
}
