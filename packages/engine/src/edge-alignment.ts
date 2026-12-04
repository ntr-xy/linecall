// edge_alignment_v1: the view's AIM check, fully pinned by its kind name (packages/engine/TRACKER-DECISIONS.md,
// "2026-12-04 — edge_alignment_v1"). sobel_orientation_v1 answers "the same camera?"; this answers "pointed the same
// way at the same zoom?", because a re-aimed or re-zoomed camera moves the counting line against the road. It measures
// the displacement and the scale change of the window's view against a reference directly, in grid pixels and
// permille, rather than scoring a similarity that would mix them with lighting. A spec supplies only the reference
// blob and two tolerances; any change to anything below is a new kind. Integer arithmetic only, so every machine
// computes the same bytes.
//
// Frames: the window's five pictures of sobel_orientation_v1 (view.ts viewPictures: the first frame of five evenly
// spaced segments, the decoded luma plane through the pinned decoder).
//
// Edge map of a picture (edgeMap()): sobel_orientation_v1's 160×90 box-mean grid, Sobel, magnitude floor (32) and
// eight sign-agnostic orientation bins (sobel-orientation.ts downscale and forEachEdge, shared, not re-spelled). Grid
// pixel p holds 1 + its bin if it is an edge, else 0. Only interior pixels can be edges.
//
// Reference (buildAimReference(), for the calibration tool): from N frames' edge maps and a cell mask (16×9 cells of
// 10×10 grid pixels, sobel_orientation_v1's cells), pixel p is a reference edge iff its cell is in the mask and p is an
// edge in a strict majority of the frames (in any bin); its bin is the bin it has in the most of those frames, the
// lowest such bin on a tie. Only reference edges vote, so a masked-out area (a burned-in clock or logo, which stays
// put when the camera turns) never votes for "unmoved", and moving traffic, seldom in the same pixel in most frames,
// drops out by the majority. The mask is applied when the reference is built and is not stored: the reference blob is
// exactly the set of pixels that vote. It is the aim's own mask, not sobel_orientation_v1's: a burned-in overlay is
// stable appearance, which identity rightly keeps, but it is not anchored to the scene. Only the reference is masked,
// not the frame: after a re-aim, scenery moves into what were masked cells and must still be found there.
//
// Match: a reference edge of bin b standing at p matches a frame at shift (dx, dy) iff q = p + (dx, dy) is inside the
// grid and the frame has an edge at q whose bin is b or a neighbour of b (cyclically, b - 1 and b + 1 mod 8). One bin
// of slack because an edge whose orientation sits near a 22.5° boundary changes bin with lighting and compression;
// position, not orientation, is what is being measured. (Zooming the reference moves edges, not their bins.)
//
// Scale steps: the reference is also compared zoomed by σ permille about the grid's centre, for each σ in SCALES =
// -300, -200, ..., 300. Zoomed by σ, a reference edge at grid pixel (x, y) stands at
//   x_σ = floor((1000 × 160 + (2x + 1 - 160) × (1000 + σ)) div 2000), likewise y_σ with 90
// (pixel centres scaled about the grid's centre, nearest pixel; σ = 0 leaves every edge in place). Without the steps
// a zoom smears each region's shift across the region (at 1.25×, 10 grid pixels across a 40-pixel region) and no
// region stays distinct; with them the residual zoom is at most 50 permille, 1 grid pixel either side of a region's
// centre.
//
// Regions: the grid is cut into 4 × 3 regions of 40 × 30 grid pixels (each 4 × 3 cells; region index row × 4 +
// column). A region's reference edges are those whose (unzoomed) position p is in it. For each frame, scale step σ and
// region, count[d] is the number of the region's reference edges that match at shift d from their zoomed position,
// for every d in [-S, S]², S = 12 grid pixels (96 px at 720p: a 64 px re-aim, 8 grid pixels, is well inside). The
// region's shift is the d with the largest count; on a tie the smallest |dx| + |dy|, then the smallest dx, then the
// smallest dy. Its rival is the largest count at any d' at Chebyshev distance ≥ 3 from that shift
// (max(|dx' - dx|, |dy' - dy|) ≥ 3: a Sobel step edge is two grid pixels wide, so the peak's own shoulders are not
// rivals). The region is valid iff peak ≥ MIN_PEAK = 32 matched edges (16 grid pixels of a two-pixel-wide edge: 128
// px of one edge line at 720p) and 4 × rival ≤ 3 × peak (no shift 3 or more grid pixels away explains three quarters
// as many edges). Distinctness, not a fraction of the reference: at night fewer of the reference's edges are visible
// at all, which must not by itself void a region, while a region with one dominant orientation (the aperture
// problem), a repeating facade, noise or no edges has rivals as high as its peak and must not vote.
//
// Fit of a frame (frameAim()): its scale step σ is the one with the most valid regions (on a tie the smallest |σ|,
// then the smallest σ). The frame is measured iff at least MIN_VALID_REGIONS = 4 of σ's regions are valid (a third;
// four regions in three rows always include two in one row, so there is a scale pair). Then, from σ's valid regions:
//   tx = the lower median of their dx, ty = the lower median of their dy (grid pixels, +x right, +y down: where the
//        frame shows the reference's centre, the zoom about it taken out);
//   scalePermille = the lower median, over every pair of them in the same row (columns i < j) of
//        σ + round(1000 × (dx_j - dx_i) / (40 × (j - i))) and every pair in the same column (rows i < j) of
//        σ + round(1000 × (dy_j - dy_i) / (30 × (j - i))), rounded half up: floor((2000 × num + den) div (2 × den)).
//        A zoom by s about any centre moves a point by (s - 1) × its offset from the centre; zoomed by σ first, the
//        regions' shifts differ by (s - 1 - σ/1000) × their unzoomed offsets, so each pair gives s - 1 in permille:
//        1.1× measures about +100, 1.25× about +250, a zoom out negative. Same row (or column) only, so a small roll
//        does not read as scale.
// The lower median (element floor((n - 1) / 2) ascending, sobel-orientation.ts lowerMedian) everywhere: robust to a
// minority of wrong regions, and one integer, no averaging.
//
// Window (windowAim()): measured iff a strict majority of its frames (3 of 5) is measured; then tx, ty and
// scalePermille are each the lower median of the measured frames' values (of 3, 4 or 5). Otherwise the window's aim is
// unmeasured: not enough evidence, which does NOT match. Conservative because an unmeasured aim is exactly the case
// in which a moved camera cannot be ruled out (a re-aim far beyond S, or one that shows new structure, leaves no region
// distinct), and a reading that should not have been counted is worse than one not counted. Calibration measures how
// often night falls here.
//
// Match (aimMatches()): measured, |tx| ≤ maxShift, |ty| ≤ maxShift and |scalePermille| ≤ maxScale.
//
// What a spec may pin (checkAim(); the engine refuses anything else, exit 78): maxShift 0..6 grid pixels (S / 2) and
// maxScale 0..150 permille (half the scale steps' reach), and a reference with at least MIN_VALID_REGIONS regions
// holding at least MIN_PEAK reference edges each (otherwise no frame could be measured). The inner half of each search
// only, because a camera moved beyond the search is not measured faithfully: its regions find the true shift's
// shoulder at the search's edge or a zoom step that leans toward it (on synthetic scenes, re-aims of 13 to 32 grid
// pixels measured either at least 8 on the moved axis or not at all), so a tolerance of half the reach keeps them
// failing.
//
// Blob (one encoder, one decoder; its sha256 pins it in the spec):
//   reference  "parallax/view/edge_alignment_v1/reference/v1\n", u8 width (160), u8 height (90), u8 bins (8), then
//              160 × 90 bytes row-major: 0 (not a reference edge) or 1 + bin (1..8).
// A blob is exactly these bytes: anything else (another tag, other dimensions or bins, a missing or trailing byte, a
// value above 8, an edge on the grid's border, where no pixel has a gradient) is refused, so each reference has
// exactly one encoding.

import { ascii } from "@parallax/core";
import { EngineRefusal } from "./errors";
import {
  BINS,
  CELL,
  CELLS,
  CELLS_X,
  downscale,
  forEachEdge,
  GRID_H,
  GRID_W,
  lowerMedian,
  ViewBlobError,
  type Mask,
} from "./sobel-orientation";

/** A grid's edges: GRID_W × GRID_H bytes row-major, 0 or 1 + the pixel's orientation bin. */
export type EdgeMap = Uint8Array;

export const REGION_W = 40;
export const REGION_H = 30;
export const REGIONS_X = GRID_W / REGION_W;
export const REGIONS_Y = GRID_H / REGION_H;
export const REGIONS = REGIONS_X * REGIONS_Y;
/** The scale steps, permille: the reference zoomed by each about the grid's centre. */
export const SCALES = [-300, -200, -100, 0, 100, 200, 300] as const;
/** The shift search's reach, grid pixels: shifts in [-SEARCH, SEARCH]². */
export const SEARCH = 12;
/** A rival is at least this far (Chebyshev, grid pixels) from the peak. */
export const RIVAL_DISTANCE = 3;
/** The fewest matched edges a valid region's peak has. */
export const MIN_PEAK = 32;
/** A valid region's peak is distinct: RIVAL_DEN × rival ≤ RIVAL_NUM × peak. */
export const RIVAL_NUM = 3;
export const RIVAL_DEN = 4;
/** The fewest valid regions a measured frame has. */
export const MIN_VALID_REGIONS = 4;
/** The largest tolerances a spec may pin. */
export const MAX_SHIFT_TOLERANCE = SEARCH / 2;
export const MAX_SCALE_TOLERANCE = 150;

const PIXELS = GRID_W * GRID_H;
const SIDE = 2 * SEARCH + 1;

/** Integer floor of a / b for integers a and b > 0 far below 2^53 (exact: see sobel-orientation.ts div). */
const floorDiv = (a: number, b: number) => Math.floor(a / b);

/** The edge map of a width × height luma picture (160b × 90b). */
export function edgeMap(luma: Uint8Array, width: number, height: number): EdgeMap {
  const out = new Uint8Array(PIXELS);
  forEachEdge(downscale(luma, width, height), (x, y, bin) => {
    out[y * GRID_W + x] = 1 + bin;
  });
  return out;
}

const checkMap = (map: EdgeMap, what: string) => {
  if (map.length !== PIXELS) throw new Error(`${what} has ${map.length} pixels, not ${GRID_W}x${GRID_H}`);
};

/** The reference of a set of frames' edge maps over a cell mask (see the file header). 1..65535 frames. */
export function buildAimReference(frames: readonly EdgeMap[], mask: Mask): EdgeMap {
  if (frames.length === 0 || frames.length > 65535)
    throw new Error(`a reference needs 1..65535 frames, not ${frames.length}`);
  if (mask.length !== CELLS) throw new Error(`a mask has ${CELLS} cells, not ${mask.length}`);
  frames.forEach((f, i) => checkMap(f, `frame ${i}`));
  const out = new Uint8Array(PIXELS);
  const votes = new Uint16Array(BINS);
  for (let y = 0; y < GRID_H; y++)
    for (let x = 0; x < GRID_W; x++) {
      if (!mask[floorDiv(y, CELL) * CELLS_X + floorDiv(x, CELL)]) continue;
      const p = y * GRID_W + x;
      votes.fill(0);
      let edged = 0;
      for (const f of frames)
        if (f[p] !== 0) {
          votes[f[p]! - 1]!++;
          edged++;
        }
      if (2 * edged <= frames.length) continue;
      let best = 0;
      for (let b = 1; b < BINS; b++) if (votes[b]! > votes[best]!) best = b;
      out[p] = 1 + best;
    }
  return out;
}

/** A region's measured shift (see the file header). */
export type RegionShift = {
  region: number;
  /** The region's reference edges. */
  edges: number;
  dx: number;
  dy: number;
  /** Matched edges at (dx, dy), and the most at any shift RIVAL_DISTANCE or more away. */
  peak: number;
  rival: number;
  valid: boolean;
};

export type AimFit = { tx: number; ty: number; scalePermille: number };

export type FrameAim = {
  /** The chosen scale step, its regions and how many are valid; the valid regions of every step, in SCALES order. */
  scale: number;
  regions: RegionShift[];
  validRegions: number;
  validByScale: number[];
  fit: AimFit | null;
};

/** For each frame pixel, the reference bins its edge matches, as bits (bin b and its two neighbours). */
function acceptance(frame: EdgeMap): Uint8Array {
  const accept = new Uint8Array(PIXELS);
  for (let p = 0; p < PIXELS; p++) {
    if (frame[p] === 0) continue;
    const b = frame[p]! - 1;
    accept[p] = (1 << b) | (1 << ((b + 1) % BINS)) | (1 << ((b + BINS - 1) % BINS));
  }
  return accept;
}

/** Does the peak (count c at shift (dx, dy)) beat the best so far under the tie-break? */
const better = (c: number, dx: number, dy: number, best: { c: number; dx: number; dy: number }) =>
  c !== best.c
    ? c > best.c
    : Math.abs(dx) + Math.abs(dy) !== Math.abs(best.dx) + Math.abs(best.dy)
      ? Math.abs(dx) + Math.abs(dy) < Math.abs(best.dx) + Math.abs(best.dy)
      : dx !== best.dx
        ? dx < best.dx
        : dy < best.dy;

/** Where a reference edge at `v` stands with the reference zoomed by `sigma` permille about the centre of `size`. */
export const zoomed = (v: number, size: number, sigma: number) =>
  floorDiv(1000 * size + (2 * v + 1 - size) * (1000 + sigma), 2000);

function regionShift(reference: EdgeMap, accept: Uint8Array, region: number, sigma: number): RegionShift {
  const x0 = (region % REGIONS_X) * REGION_W;
  const y0 = floorDiv(region, REGIONS_X) * REGION_H;
  const counts = new Uint32Array(SIDE * SIDE);
  let edges = 0;
  for (let y = y0; y < y0 + REGION_H; y++)
    for (let x = x0; x < x0 + REGION_W; x++) {
      const r = reference[y * GRID_W + x]!;
      if (r === 0) continue;
      edges++;
      const bit = 1 << (r - 1);
      const [zx, zy] = [zoomed(x, GRID_W, sigma), zoomed(y, GRID_H, sigma)];
      // Shifts that land outside the grid match nothing: there is no frame there.
      const dxLo = Math.max(-SEARCH, -zx);
      const dxHi = Math.min(SEARCH, GRID_W - 1 - zx);
      for (let dy = Math.max(-SEARCH, -zy); dy <= Math.min(SEARCH, GRID_H - 1 - zy); dy++) {
        const row = (zy + dy) * GRID_W + zx;
        const at = (dy + SEARCH) * SIDE + SEARCH;
        for (let dx = dxLo; dx <= dxHi; dx++) if (accept[row + dx]! & bit) counts[at + dx]!++;
      }
    }
  const best = { c: -1, dx: 0, dy: 0 };
  for (let dy = -SEARCH; dy <= SEARCH; dy++)
    for (let dx = -SEARCH; dx <= SEARCH; dx++) {
      const c = counts[(dy + SEARCH) * SIDE + dx + SEARCH]!;
      if (better(c, dx, dy, best)) Object.assign(best, { c, dx, dy });
    }
  let rival = 0;
  for (let dy = -SEARCH; dy <= SEARCH; dy++)
    for (let dx = -SEARCH; dx <= SEARCH; dx++)
      if (Math.max(Math.abs(dx - best.dx), Math.abs(dy - best.dy)) >= RIVAL_DISTANCE)
        rival = Math.max(rival, counts[(dy + SEARCH) * SIDE + dx + SEARCH]!);
  const peak = best.c;
  return { region, edges, dx: best.dx, dy: best.dy, peak, rival, valid: validRegion(peak, rival) };
}

/** Is a region with this peak and rival valid (see the file header)? */
export const validRegion = (peak: number, rival: number) => peak >= MIN_PEAK && RIVAL_DEN * rival <= RIVAL_NUM * peak;

/** round(1000 × num / den), half up, for den > 0. */
const permille = (num: number, den: number) => floorDiv(2000 * num + den, 2 * den);

/**
 * The fit of a frame's regions measured at scale step `sigma`, or null if fewer than MIN_VALID_REGIONS are valid (see
 * the file header).
 */
export function fitRegions(regions: readonly RegionShift[], sigma: number): AimFit | null {
  const valid = regions.filter((r) => r.valid);
  if (valid.length < MIN_VALID_REGIONS) return null;
  const slopes: number[] = [];
  for (const [i, a] of valid.entries())
    for (const b of valid.slice(i + 1)) {
      const [ca, ra] = [a.region % REGIONS_X, floorDiv(a.region, REGIONS_X)];
      const [cb, rb] = [b.region % REGIONS_X, floorDiv(b.region, REGIONS_X)];
      if (ra === rb) slopes.push(sigma + permille(b.dx - a.dx, REGION_W * (cb - ca)));
      else if (ca === cb) slopes.push(sigma + permille(b.dy - a.dy, REGION_H * (rb - ra)));
    }
  return {
    tx: lowerMedian(valid.map((r) => r.dx)),
    ty: lowerMedian(valid.map((r) => r.dy)),
    scalePermille: lowerMedian(slopes),
  };
}

/** A frame's edge map measured against a reference (see the file header). */
export function frameAim(frame: EdgeMap, reference: EdgeMap): FrameAim {
  checkMap(frame, "a frame");
  checkMap(reference, "a reference");
  const accept = acceptance(frame);
  const steps = SCALES.map((sigma) => {
    const regions = Array.from({ length: REGIONS }, (_, r) => regionShift(reference, accept, r, sigma));
    return { sigma, regions, valid: regions.filter((r) => r.valid).length };
  });
  let best = steps[0]!;
  for (const s of steps)
    if (
      s.valid > best.valid ||
      (s.valid === best.valid &&
        (Math.abs(s.sigma) < Math.abs(best.sigma) ||
          (Math.abs(s.sigma) === Math.abs(best.sigma) && s.sigma < best.sigma)))
    )
      best = s;
  return {
    scale: best.sigma,
    regions: best.regions,
    validRegions: best.valid,
    validByScale: steps.map((s) => s.valid),
    fit: fitRegions(best.regions, best.sigma),
  };
}

export type WindowAim = {
  /** The window's aim, or null: not enough evidence (fewer than a strict majority of its frames measured). */
  fit: AimFit | null;
  measuredFrames: number;
  /** Per frame, in order. */
  validRegions: number[];
};

/** The window's aim from its frames' (see the file header). */
export function windowAim(frames: readonly FrameAim[]): WindowAim {
  if (frames.length === 0) throw new Error("a window needs frames");
  const fits = frames.flatMap((f) => (f.fit ? [f.fit] : []));
  const validRegions = frames.map((f) => f.validRegions);
  if (2 * fits.length <= frames.length) return { fit: null, measuredFrames: fits.length, validRegions };
  return {
    fit: {
      tx: lowerMedian(fits.map((f) => f.tx)),
      ty: lowerMedian(fits.map((f) => f.ty)),
      scalePermille: lowerMedian(fits.map((f) => f.scalePermille)),
    },
    measuredFrames: fits.length,
    validRegions,
  };
}

/** The aim of a window's pictures (width × height luma planes) against a reference. */
export function aim(pictures: readonly Uint8Array[], width: number, height: number, reference: EdgeMap): WindowAim {
  return windowAim(pictures.map((p) => frameAim(edgeMap(p, width, height), reference)));
}

export type AimTolerance = { maxShift: number; maxScale: number };

/** Does the window's aim match within the tolerance? Not enough evidence does not. */
export function aimMatches(w: WindowAim, { maxShift, maxScale }: AimTolerance): boolean {
  return (
    w.fit !== null &&
    Math.abs(w.fit.tx) <= maxShift &&
    Math.abs(w.fit.ty) <= maxShift &&
    Math.abs(w.fit.scalePermille) <= maxScale
  );
}

/** The reference edges in each region. */
export function regionEdges(reference: EdgeMap): number[] {
  checkMap(reference, "a reference");
  const out = new Array<number>(REGIONS).fill(0);
  for (let p = 0; p < PIXELS; p++)
    if (reference[p] !== 0) {
      const [x, y] = [p % GRID_W, floorDiv(p, GRID_W)];
      out[floorDiv(y, REGION_H) * REGIONS_X + floorDiv(x, REGION_W)]!++;
    }
  return out;
}

/**
 * Refuses what a spec may not pin (see the file header): a tolerance out of range (EngineRefusal), or a reference
 * with fewer than MIN_VALID_REGIONS regions of at least MIN_PEAK edges (ViewBlobError).
 */
export function checkAim(reference: EdgeMap, { maxShift, maxScale }: AimTolerance): void {
  if (!Number.isInteger(maxShift) || maxShift < 0 || maxShift > MAX_SHIFT_TOLERANCE)
    throw new EngineRefusal(`an edge_alignment_v1 maxShift must be 0..${MAX_SHIFT_TOLERANCE}, not ${maxShift}`);
  if (!Number.isInteger(maxScale) || maxScale < 0 || maxScale > MAX_SCALE_TOLERANCE)
    throw new EngineRefusal(`an edge_alignment_v1 maxScale must be 0..${MAX_SCALE_TOLERANCE}, not ${maxScale}`);
  const usable = regionEdges(reference).filter((n) => n >= MIN_PEAK).length;
  if (usable < MIN_VALID_REGIONS)
    throw new ViewBlobError(
      `the reference has ${usable} regions of at least ${MIN_PEAK} edges, edge_alignment_v1 needs ${MIN_VALID_REGIONS}`,
    );
}

// ---------------------------------------------------------------------------------------------------------------
// Blob

export const AIM_REFERENCE_TAG = ascii("parallax/view/edge_alignment_v1/reference/v1\n");
const HEAD = AIM_REFERENCE_TAG.length + 3;

/** The first border pixel holding an edge, or -1. */
const borderEdge = (map: EdgeMap) => {
  for (let p = 0; p < PIXELS; p++) {
    const [x, y] = [p % GRID_W, floorDiv(p, GRID_W)];
    if (map[p] !== 0 && (x === 0 || y === 0 || x === GRID_W - 1 || y === GRID_H - 1)) return p;
  }
  return -1;
};

function checkReferenceMap(map: EdgeMap, error: (message: string) => Error): void {
  if (map.length !== PIXELS) throw error(`a reference has ${map.length} pixels, not ${PIXELS}`);
  const over = map.findIndex((v) => v > BINS);
  if (over >= 0) throw error(`reference pixel ${over} is ${map[over]}, not 0..${BINS}`);
  const edge = borderEdge(map);
  if (edge >= 0) throw error(`reference pixel ${edge} is on the grid's border, where nothing is an edge`);
}

export function encodeAimReference(reference: EdgeMap): Uint8Array {
  checkReferenceMap(reference, (m) => new Error(m));
  const out = new Uint8Array(HEAD + PIXELS);
  out.set(AIM_REFERENCE_TAG);
  out.set([GRID_W, GRID_H, BINS], AIM_REFERENCE_TAG.length);
  out.set(reference, HEAD);
  return out;
}

export function decodeAimReference(bytes: Uint8Array): EdgeMap {
  const tag = AIM_REFERENCE_TAG;
  if (bytes.length < tag.length || !tag.every((x, i) => bytes[i] === x))
    throw new ViewBlobError("not an edge_alignment_v1 reference (wrong tag)");
  const [w, h, bins] = [bytes[tag.length], bytes[tag.length + 1], bytes[tag.length + 2]];
  if (w !== GRID_W || h !== GRID_H || bins !== BINS)
    throw new ViewBlobError(
      `a reference of ${w}x${h} pixels, ${bins} bins; edge_alignment_v1 has ${GRID_W}x${GRID_H}, ${BINS}`,
    );
  if (bytes.length !== HEAD + PIXELS)
    throw new ViewBlobError(`a reference of ${bytes.length} bytes, edge_alignment_v1 has ${HEAD + PIXELS}`);
  const reference = bytes.slice(HEAD);
  checkReferenceMap(reference, (m) => new ViewBlobError(m));
  return reference;
}
