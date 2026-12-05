// sobel_orientation_v1: the view fingerprint, fully pinned by its kind name (packages/engine/TRACKER-DECISIONS.md,
// "2026-12-04 — sobel_orientation_v1"). A spec carries only a mask, a reference and a threshold; any change to
// anything below is a new kind. Integer arithmetic only, so every machine computes the same bytes.
//
// Frames. Of a window's N fetched segments (the tracking range, ascending sq), segments
// floor((2k + 1) × N / 10) for k = 0..4 are sampled (five, evenly spaced, repeats allowed when N < 5). From each, the
// first frame (its IDR picture: segment.ts requires one) is decoded on its own through the pinned decoder as the
// decoded luma plane, unconverted (decode.ts, pixelFormat "luma"), at the rung's full size. A segment decodes to the
// same frames alone as within the window, so this is the window's own footage; only the sampled segments are decoded
// a second time (decoding cannot start mid-segment).
//
// Features of one frame (features()):
//   1. Downscale. The picture must be 160b × 90b for a whole b ≥ 1 (16:9; any other size is refused). Each pixel of
//      the 160×90 grid is the mean of its b×b box, rounded half up: (sum + floor(b²/2)) div b².
//   2. Sobel on the grid's interior pixels (x 1..158, y 1..88; the border has none), y pointing down:
//        gx = (p[y-1][x+1] + 2p[y][x+1] + p[y+1][x+1]) - (p[y-1][x-1] + 2p[y][x-1] + p[y+1][x-1])
//        gy = (p[y+1][x-1] + 2p[y+1][x] + p[y+1][x+1]) - (p[y-1][x-1] + 2p[y-1][x] + p[y-1][x+1])
//      Weight m = |gx| + |gy| (always even). A pixel with m < 32 does not vote (MAGNITUDE_FLOOR: a step of 8 grid
//      luma levels).
//   3. Orientation, sign-agnostic, 8 bins of 22.5° centred on 0°, 22.5°, …, 157.5° (bin k ≈ k × 22.5° from +x toward
//      +y, modulo 180°). With a = |gx|, g = |gy|, q = the number of T in TANGENTS = [815, 2737, 6130, 20592]
//      (round(4096 × tan) of 11.25°, 33.75°, 56.25°, 78.75°) with 4096 × g > T × a; the bin is q when gx and gy have
//      the same sign or either is 0, else (8 - q) mod 8.
//   4. Cells: a 16×9 grid of 10×10 grid pixels (cell = (x div 10, y div 10), index row × 16 + column). A cell's
//      histogram sums the weights of its voting pixels per bin. Total W = 0: the cell has no edges and is all zeros.
//      Otherwise it is normalized to sum exactly Q = 4096: bin b gets (h[b] × Q) div W, and the Q - Σ units left over
//      go one each to the bins with the largest remainder (h[b] × Q) mod W, lower bin first on ties (normalize()).
//
// Score of a frame against a reference (frameScore()): over the mask's cells M,
//   (1000 × Σ_{c∈M} Σ_b min(frame[c][b], reference[c][b])) div (Q × |M|)
// (histogram intersection, milli). A cell with no edges in the frame scores 0, so a black frame scores 0.
//
// What a spec may pin (checkView(); the engine refuses anything else, exit 78): a mask of at least 36 cells
// (MIN_MASK_CELLS, a quarter of the picture), every one with edges in the reference, and a threshold of 1..1000 (0
// would match every window, a black one included). 36 because one cell then moves a frame score by at most
// 1000 / 36 < 28 milli: the dev probe's gap between the same camera at night and the nearest other camera, about 180
// milli, takes at least 7 cells changing completely, in at least 3 of the 5 frames, so a handful of cells (a sign, a
// lit window, a passing bus) cannot decide a match.
//
// Window score: the median of the five frame scores (the 3rd smallest), so two occluded frames cannot move it. The
// view matches iff the score is at least the spec's threshold (core's viewMatches).
//
// Reference (buildReference(), for the calibration tool): from N frames' features, a cell that has edges in more
// than half of the frames is the sum of those frames' normalized histograms, normalized to Q as above; any other cell
// has no edges.
//
// Blobs (one encoder and one decoder each; sha256 of the blob file pins it in the spec):
//   mask       "parallax/view/sobel_orientation_v1/mask/v1\n", u8 columns (16), u8 rows (9), then 18 bytes: cell i
//              counts iff bit (i mod 8) (least significant first) of byte (i div 8) is set.
//   reference  "parallax/view/sobel_orientation_v1/reference/v1\n", u8 columns (16), u8 rows (9), u8 bins (8),
//              u16 Q (4096), then 144 × 8 u16 (cell-major, bin-minor); each cell all 0 or summing to Q. Big-endian.
// A blob is exactly these bytes: anything else (another tag, other dimensions, a missing or trailing byte, a cell not
// summing to 0 or Q) is refused, so each mask and reference has exactly one encoding.

import { ascii } from "@parallax/core";
import { EngineRefusal } from "./errors";

export const GRID_W = 160;
export const GRID_H = 90;
export const CELL = 10;
export const CELLS_X = GRID_W / CELL;
export const CELLS_Y = GRID_H / CELL;
export const CELLS = CELLS_X * CELLS_Y;
export const BINS = 8;
/** round(4096 × tan θ) for the bin boundaries θ = 11.25°, 33.75°, 56.25°, 78.75°. */
export const TANGENTS = [815, 2737, 6130, 20592] as const;
const TANGENT_SCALE = 4096;
export const MAGNITUDE_FLOOR = 32;
/** What a cell's normalized histogram sums to. */
export const Q = 4096;
/** Frames (segments) sampled per window. */
export const VIEW_FRAMES = 5;

/** A frame's features or a reference: CELLS × BINS normalized counts, cell-major. */
export type CellHistograms = Uint16Array;
/** Which cells count, by cell index. */
export type Mask = readonly boolean[];

/**
 * Integer quotient of non-negative integers. Exact: for a + b ≤ 2^53 the correctly rounded quotient never reaches
 * the next integer, and every operand here is far below that.
 */
const div = (a: number, b: number) => Math.floor(a / b);

/** A view blob that is missing, is not the bytes the spec pins, or is not a well-formed blob of its kind. */
export class ViewBlobError extends EngineRefusal {
  override name = "ViewBlobError";
}

/** The box side b for a width × height picture (160b × 90b), or null if it has none. */
export function boxSide(width: number, height: number): number | null {
  const b = width / GRID_W;
  return Number.isInteger(b) && b >= 1 && height === GRID_H * b ? b : null;
}

/** The 160×90 box-averaged grid of a width × height luma picture. */
export function downscale(luma: Uint8Array, width: number, height: number): Uint8Array {
  const b = boxSide(width, height);
  if (b === null) throw new Error(`a ${width}x${height} picture is not ${GRID_W}b x ${GRID_H}b`);
  if (luma.length !== width * height) throw new Error(`${luma.length} bytes is not a ${width}x${height} luma plane`);
  const sums = new Uint32Array(GRID_W * GRID_H);
  for (let y = 0; y < height; y++) {
    const row = div(y, b) * GRID_W;
    for (let x = 0; x < width; x++) sums[row + div(x, b)]! += luma[y * width + x]!;
  }
  const area = b * b;
  const half = div(area, 2);
  return Uint8Array.from(sums, (s) => div(s + half, area));
}

/** The orientation bin of a gradient (gx, gy), 0..7. */
export function orientationBin(gx: number, gy: number): number {
  const a = Math.abs(gx);
  const g = Math.abs(gy);
  let q = 0;
  for (const t of TANGENTS) if (TANGENT_SCALE * g > t * a) q++;
  return (gx < 0 && gy > 0) || (gx > 0 && gy < 0) ? (BINS - q) % BINS : q;
}

/**
 * `weights` (BINS per cell, raw) normalized cell by cell: a cell with total 0 stays all zero, any other sums to Q,
 * largest remainders first, lower bin on ties.
 */
export function normalize(weights: ArrayLike<number>): CellHistograms {
  const cells = weights.length / BINS;
  const out = new Uint16Array(weights.length);
  for (let c = 0; c < cells; c++) {
    const at = c * BINS;
    let total = 0;
    for (let b = 0; b < BINS; b++) total += weights[at + b]!;
    if (total === 0) continue;
    const rem: number[] = [];
    let given = 0;
    for (let b = 0; b < BINS; b++) {
      const scaled = weights[at + b]! * Q;
      out[at + b] = div(scaled, total);
      given += out[at + b]!;
      rem.push(scaled - out[at + b]! * total);
    }
    const order = [...rem.keys()].sort((i, j) => rem[j]! - rem[i]! || i - j);
    for (let k = 0; k < Q - given; k++) out[at + order[k]!]!++;
  }
  return out;
}

/** The features of a width × height luma picture (160b × 90b). */
export function features(luma: Uint8Array, width: number, height: number): CellHistograms {
  const weights = new Uint32Array(CELLS * BINS);
  forEachEdge(downscale(luma, width, height), (x, y, bin, m) => {
    weights[(div(y, CELL) * CELLS_X + div(x, CELL)) * BINS + bin]! += m;
  });
  return normalize(weights);
}

/**
 * Steps 2 and 3 on a 160×90 grid: calls `visit(x, y, bin, m)` for each interior grid pixel whose Sobel weight m
 * reaches `floor`, row by row, left to right. sobel_orientation_v1's floor is MAGNITUDE_FLOOR; edge_alignment_v1
 * passes its own.
 */
export function forEachEdge(
  p: Uint8Array,
  visit: (x: number, y: number, bin: number, m: number) => void,
  floor: number = MAGNITUDE_FLOOR,
): void {
  if (p.length !== GRID_W * GRID_H) throw new Error(`${p.length} grid pixels, not ${GRID_W}x${GRID_H}`);
  if (!Number.isInteger(floor) || floor < 0) throw new Error(`a magnitude floor is a whole number, not ${floor}`);
  // Only the interior has a gradient; a read outside the grid is a bug, not a 0 (or a neighbouring row's pixel).
  const at = (x: number, y: number) => {
    if (x < 0 || x >= GRID_W || y < 0 || y >= GRID_H) throw new Error(`grid pixel (${x}, ${y}) is outside the grid`);
    return p[y * GRID_W + x]!;
  };
  for (let y = 1; y < GRID_H - 1; y++)
    for (let x = 1; x < GRID_W - 1; x++) {
      const gx =
        at(x + 1, y - 1) + 2 * at(x + 1, y) + at(x + 1, y + 1) - at(x - 1, y - 1) - 2 * at(x - 1, y) - at(x - 1, y + 1);
      const gy =
        at(x - 1, y + 1) + 2 * at(x, y + 1) + at(x + 1, y + 1) - at(x - 1, y - 1) - 2 * at(x, y - 1) - at(x + 1, y - 1);
      const m = Math.abs(gx) + Math.abs(gy);
      if (m >= floor) visit(x, y, orientationBin(gx, gy), m);
    }
}

/** The fewest cells a mask may have (see the file header). */
export const MIN_MASK_CELLS = 36;

const cellTotal = (h: CellHistograms, c: number) => {
  let t = 0;
  for (let b = 0; b < BINS; b++) t += h[c * BINS + b]!;
  return t;
};

/** A frame's score against a reference over a mask, milli (0..1000). */
export function frameScore(frame: CellHistograms, reference: CellHistograms, mask: Mask): number {
  let cells = 0;
  let common = 0;
  for (let c = 0; c < CELLS; c++) {
    if (!mask[c]) continue;
    cells++;
    for (let b = 0; b < BINS; b++) common += Math.min(frame[c * BINS + b]!, reference[c * BINS + b]!);
  }
  if (cells === 0) throw new Error("an empty mask has no score");
  return div(1000 * common, Q * cells);
}

/** The median of an odd number of scores. */
export function median(scores: readonly number[]): number {
  if (scores.length % 2 !== 1) throw new Error(`the median of ${scores.length} scores is not one of them`);
  return [...scores].sort((a, b) => a - b)[(scores.length - 1) / 2]!;
}

/** A window's score: the median of its frames' scores (see the file header), and those scores. */
export function windowScore(
  frames: readonly CellHistograms[],
  reference: CellHistograms,
  mask: Mask,
): { score: number; frames: number[] } {
  const scores = frames.map((f) => frameScore(f, reference, mask));
  return { score: median(scores), frames: scores };
}

/** The lower median: element floor((n - 1) / 2) of the ascending order (the median for an odd count). */
export function lowerMedian(xs: readonly number[]): number {
  if (xs.length === 0) throw new Error("an empty list has no median");
  return [...xs].sort((a, b) => a - b)[Math.floor((xs.length - 1) / 2)]!;
}

/** The positions of the sampled segments among a window's `n` segments (n ≥ 1). */
export function sampledSegments(n: number): number[] {
  if (!Number.isInteger(n) || n < 1) throw new Error(`a window of ${n} segments has nothing to sample`);
  return Array.from({ length: VIEW_FRAMES }, (_, k) => div((2 * k + 1) * n, 2 * VIEW_FRAMES));
}

/** The reference of a set of frames' features (see the file header). At most 2^16 frames. */
export function buildReference(frames: readonly CellHistograms[]): CellHistograms {
  if (frames.length === 0 || frames.length > 65536)
    throw new Error(`a reference needs 1..65536 frames, not ${frames.length}`);
  const sums = new Uint32Array(CELLS * BINS); // at most 65536 frames × Q = 2^28
  for (let c = 0; c < CELLS; c++) {
    const edged = frames.filter((f) => cellTotal(f, c) !== 0);
    if (2 * edged.length <= frames.length) continue;
    for (const f of edged) for (let b = 0; b < BINS; b++) sums[c * BINS + b]! += f[c * BINS + b]!;
  }
  return normalize(sums);
}

// ---------------------------------------------------------------------------------------------------------------
// Blobs

export const MASK_TAG = ascii("parallax/view/sobel_orientation_v1/mask/v1\n");
export const REFERENCE_TAG = ascii("parallax/view/sobel_orientation_v1/reference/v1\n");
const MASK_BYTES = CELLS / 8; // 18: no padding bits

const startsWith = (bytes: Uint8Array, tag: Uint8Array) =>
  bytes.length >= tag.length && tag.every((x, i) => bytes[i] === x);

export function encodeMask(mask: Mask): Uint8Array {
  if (mask.length !== CELLS) throw new Error(`a mask has ${CELLS} cells, not ${mask.length}`);
  const out = new Uint8Array(MASK_TAG.length + 2 + MASK_BYTES);
  out.set(MASK_TAG);
  out[MASK_TAG.length] = CELLS_X;
  out[MASK_TAG.length + 1] = CELLS_Y;
  const bits = MASK_TAG.length + 2;
  mask.forEach((on, i) => {
    if (on) out[bits + (i >> 3)]! |= 1 << (i & 7);
  });
  return out;
}

export function decodeMask(bytes: Uint8Array): boolean[] {
  if (!startsWith(bytes, MASK_TAG)) throw new ViewBlobError("not a sobel_orientation_v1 mask (wrong tag)");
  const [cols, rows] = [bytes[MASK_TAG.length], bytes[MASK_TAG.length + 1]];
  if (cols !== CELLS_X || rows !== CELLS_Y)
    throw new ViewBlobError(`a mask of ${cols}x${rows} cells, sobel_orientation_v1 has ${CELLS_X}x${CELLS_Y}`);
  if (bytes.length !== MASK_TAG.length + 2 + MASK_BYTES)
    throw new ViewBlobError(
      `a mask of ${bytes.length} bytes, sobel_orientation_v1 has ${MASK_TAG.length + 2 + MASK_BYTES}`,
    );
  const bits = bytes.subarray(MASK_TAG.length + 2);
  return Array.from({ length: CELLS }, (_, i) => (bits[i >> 3]! & (1 << (i & 7))) !== 0);
}

export function encodeReference(reference: CellHistograms): Uint8Array {
  checkHistograms(reference, (m) => new Error(m));
  const head = REFERENCE_TAG.length;
  const out = new Uint8Array(head + 5 + 2 * CELLS * BINS);
  const view = new DataView(out.buffer);
  out.set(REFERENCE_TAG);
  out.set([CELLS_X, CELLS_Y, BINS], head);
  view.setUint16(head + 3, Q);
  reference.forEach((v, i) => view.setUint16(head + 5 + 2 * i, v));
  return out;
}

export function decodeReference(bytes: Uint8Array): CellHistograms {
  if (!startsWith(bytes, REFERENCE_TAG)) throw new ViewBlobError("not a sobel_orientation_v1 reference (wrong tag)");
  const head = REFERENCE_TAG.length;
  const [cols, rows, bins] = [bytes[head], bytes[head + 1], bytes[head + 2]];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const q = bytes.length >= head + 5 ? view.getUint16(head + 3) : undefined;
  if (cols !== CELLS_X || rows !== CELLS_Y || bins !== BINS || q !== Q)
    throw new ViewBlobError(
      `a reference of ${cols}x${rows} cells, ${bins} bins, scale ${q}; sobel_orientation_v1 has ` +
        `${CELLS_X}x${CELLS_Y}, ${BINS}, ${Q}`,
    );
  const want = head + 5 + 2 * CELLS * BINS;
  if (bytes.length !== want)
    throw new ViewBlobError(`a reference of ${bytes.length} bytes, sobel_orientation_v1 has ${want}`);
  const reference = Uint16Array.from({ length: CELLS * BINS }, (_, i) => view.getUint16(head + 5 + 2 * i));
  checkHistograms(reference, (m) => new ViewBlobError(m));
  return reference;
}

function checkHistograms(h: CellHistograms, error: (message: string) => Error): void {
  if (h.length !== CELLS * BINS) throw error(`a reference has ${CELLS * BINS} counts, not ${h.length}`);
  for (let c = 0; c < CELLS; c++) {
    const t = cellTotal(h, c);
    if (t !== 0 && t !== Q) throw error(`reference cell ${c} sums to ${t}, not 0 or ${Q}`);
  }
}

/**
 * Refuses what a spec may not pin (see the file header): a threshold outside 1..1000 (EngineRefusal), or a mask and
 * reference that cannot score: a mask of fewer than MIN_MASK_CELLS cells, or a mask cell with no edges in the
 * reference (ViewBlobError).
 */
export function checkView(mask: Mask, reference: CellHistograms, threshold: number): void {
  if (!Number.isInteger(threshold) || threshold < 1 || threshold > 1000)
    throw new EngineRefusal(`a sobel_orientation_v1 threshold must be 1..1000, not ${threshold}`);
  const cells = mask.filter((on) => on).length;
  if (cells < MIN_MASK_CELLS)
    throw new ViewBlobError(`the mask has ${cells} cells, sobel_orientation_v1 needs at least ${MIN_MASK_CELLS}`);
  const bare = mask.flatMap((on, c) => (on && cellTotal(reference, c) === 0 ? [c] : []));
  if (bare.length) throw new ViewBlobError(`mask cells ${bare.join(", ")} have no edges in the reference`);
}
