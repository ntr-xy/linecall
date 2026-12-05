// edge_alignment_v1: the view's AIM check, fully pinned by its kind name (packages/engine/TRACKER-DECISIONS.md,
// "2026-12-04 — edge_alignment_v1" and its amendment after the review of slice 2b). sobel_orientation_v1 answers "the
// same camera?"; this answers "pointed the same way, at the same zoom and roll?", because a re-aimed, re-zoomed or
// rolled camera moves the counting line against the road. It measures the window's displacement, scale change and
// roll against a reference directly, rather than scoring a similarity that would mix them with lighting. A spec
// supplies only the reference blob and three tolerances; any change to anything below is a new kind. Integer
// arithmetic only, so every machine computes the same bytes.
//
// Frames: the window's five pictures of sobel_orientation_v1 (view.ts viewPictures: the first frame of five evenly
// spaced segments, the decoded luma plane through the pinned decoder).
//
// Edge map of a picture (edgeMap()): sparse and lighting-normalised.
//   1. sobel_orientation_v1's 160×90 box-mean grid, Sobel and eight sign-agnostic orientation bins (sobel-orientation.ts
//      downscale and forEachEdge, shared, not re-spelled), with the aim's own magnitude floor AIM_MAGNITUDE_FLOOR = 10:
//      where box means differ by rounding alone (at most 1 level) |gx|, |gy| ≤ 4, so m ≤ 8, and m is always even.
//      Below the floor (and on the border) a pixel's magnitude is 0.
//   2. Non-maximum suppression along the gradient: bin 2k is the gradient direction k × 45°, with neighbour step
//      (1, 0), (1, 1), (0, 1), (-1, 1) for k = 0..3; an odd bin lies between two of those directions and uses both. A
//      pixel p is a ridge iff for each of its bin's steps s: p - s and p + s are interior, m(p) > m(p - s) and
//      m(p) ≥ m(p + s) (of a two-pixel plateau exactly one pixel survives; a border pixel has no gradient to compare
//      with, so a pixel beside the border is no ridge across it, and a smooth gradient running into the border, a sky
//      say, leaves no ridge anchored to the frame rather than to the scene).
//   3. Rank floor: the cut-off is the EDGE_BUDGET-th largest ridge magnitude, EDGE_BUDGET = 1738 (1/8 of the 158 × 88
//      interior grid pixels); every ridge at or above it is an edge (ties all kept, so the rule does not depend on
//      where a ridge sits); a frame with fewer ridges keeps them all. A dark frame and a bright one keep the same
//      number of edges.
// Grid pixel p holds 1 + its bin if it is an edge, else 0. Only interior pixels can be edges.
//
// Reference: K appearance maps, 1 ≤ K ≤ MAX_APPEARANCES = 3, in order (calibration groups its frames by appearance,
// e.g. day and night; the kind knows only K maps). Each map (buildAppearance(), for the calibration tool) is built from
// one group of frames' edge maps and a cell mask (16×9 cells of 10×10 grid pixels, sobel_orientation_v1's cells):
// pixel p is a reference edge iff its cell is in the mask and p is an edge in a strict majority of the group's frames
// (in any bin); its bin is the bin it has in the most of those frames, the lowest such bin on a tie. Only reference
// edges vote, so a masked-out area (a burned-in clock or logo, which stays put when the camera turns) never votes for
// "unmoved", and moving traffic, seldom in the same pixel in most frames, drops out by the majority. The mask is
// applied when a map is built and is not stored: each map is exactly the set of pixels that vote. Only the reference
// is masked, not the frame: after a re-aim, scenery moves into what were masked cells and must still be found there.
// buildAimReference() builds one map per group, in the groups' order.
//
// Match: a reference edge of bin b standing at p matches a frame at shift (dx, dy) iff q = p + (dx, dy) is inside the
// grid and the frame has an edge exactly at q whose bin is b or a neighbour of b (cyclically, b - 1 and b + 1 mod 8).
// One bin of slack because an orientation near a 22.5° boundary changes bin with lighting and compression; no slack in
// position, because a ridge is one pixel wide and a positional slack would widen the peak into a plateau whose
// tie-break leans toward "unmoved".
//
// Scale steps: the reference is also compared zoomed by σ permille about the grid's centre, for each σ in SCALES =
// -300, -200, ..., 300. Zoomed by σ, a reference edge at grid pixel (x, y) stands at
//   x_σ = floor((1000 × 160 + (2x + 1 - 160) × (1000 + σ)) div 2000), likewise y_σ with 90
// (pixel centres scaled about the grid's centre, nearest pixel; σ = 0 leaves every edge in place).
//
// Regions: the grid is cut into 4 × 3 regions of 40 × 30 grid pixels (each 4 × 3 cells; region index row × 4 +
// column). A region's reference edges are those whose (unzoomed) position p is in it. For each frame, scale step σ and
// region, count[d] is the number of the region's reference edges that match at shift d from their zoomed position,
// for every d in [-ALIAS_X, ALIAS_X] × [-ALIAS_Y, ALIAS_Y] = [-40, 40] × [-30, 30] (one region's size). The region's
// shift is the d in [-SEARCH, SEARCH]², SEARCH = 12, with the largest count; on a tie the smallest |dx| + |dy|, then the
// smallest dx, then the smallest dy. Its rival is the largest count at any d' in the whole [-40, 40] × [-30, 30] at
// Chebyshev distance ≥ RIVAL_DISTANCE = 3 from that shift (the peak's own spread is a ridge's jitter, 1, plus the
// residual zoom between scale steps, at most 1 across a region). The region is valid iff peak ≥ MIN_PEAK = 32 matched
// edges and 4 × rival ≤ 3 × peak. A peak beyond the search as good as the chosen one (an alias of a structure that
// repeats within a region's size, or a re-aim of 13 to 40 grid pixels whose true peak is outside the search) thus
// voids the region instead of letting it measure the wrong shift; noise, one dominant orientation or no edges leave
// rivals as high as the peak.
//
// Scale step of a frame (chooseScale()): the step with the most valid regions; on a tie the smallest |σ|, then the
// smallest σ.
//
// Fit of a frame against one map (frameAim(), fitRegions()), over that step's valid regions. A region whose unzoomed centre is P = (X, Y) grid
// pixels from the grid's centre (X in -60, -20, 20, 60; Y in -30, 0, 30) shifts, under the model, by
//   (α X - β Y + tx, β X + α Y + ty),
// the frame showing the reference transformed by (1 + σ / 1000 + α) I + β J (J the quarter turn) and moved by
// (tx, ty). Every model is held exactly, as integers over a common positive denominator.
//   1. Fewer than MIN_VALID_REGIONS = 4 valid regions: unmeasured.
//   2. Each pair of valid regions (i < j in region order) defines the model through both exactly. The pair whose model
//      has the most valid regions within INLIER = 1 grid pixel (both components, |shift - model| ≤ 1) wins; the first
//      pair on a tie.
//   3. The least-squares model over the winning pair's agreeing regions.
//   4. Consensus: the valid regions within INLIER of that model. Measured iff they are a strict majority of the valid
//      regions and the model's scale 1 + σ / 1000 + α is positive (a model that folds the picture onto a point or
//      through it is no view of the scene); otherwise unmeasured.
//   5. tx, ty (grid pixels, +x right, +y down), scalePermille = σ + 1000 α and rollPermille = 1000 β / (1 + σ / 1000 +
//      α) (1000 × the tangent of the roll; + is clockwise on screen), each rounded half away from zero, so that -x
//      gives -round(x): no direction of movement is favoured.
//
// The window's map (chooseReference(), aim()): every frame is measured against every map, and the window uses ONE map:
// the one against which the most frames are measured; on a tie the one whose measured frames have the most consensus
// regions in total; on a tie the lowest index. Frames measured against different maps are never combined. The choice
// looks only at how much was measured, never at the values, and every map is the same static scene from the reference
// pose (appearance changes which edges are present, not where), so a moved view measures as moved against any map.
//
// Window (windowAim(), over the chosen map's frames): measured iff all its frames but one at most are measured (4 of 5;
// they are then a strict majority, which a window of one or two frames must also be) and every two measured frames
// agree: tx and ty within AGREE_SHIFT = 1 grid pixel, scalePermille and rollPermille within AGREE_PERMILLE = 17 (the
// change that moves the outermost region centres, 60 grid pixels from the centre, by one grid pixel). Each component is
// then the measured frames' value of largest magnitude, the positive one on a tie, so the window matches only if every
// measured frame would. Otherwise the window's aim is unmeasured: not enough evidence, which does NOT match. Not two
// unmeasured frames: a camera that jumps mid-window beyond the search leaves its later frames unmeasured rather than
// disagreeing, so three aligned frames and two unmeasured ones would pass it. A single unmeasured frame is not seen
// (the accepted limit: a move must then hide in one sampled segment of five).
//
// Match (aimMatches()): measured, |tx| ≤ maxShift, |ty| ≤ maxShift, |scalePermille| ≤ maxScale and |rollPermille| ≤
// maxRoll.
//
// What a spec may pin (checkAim(); the engine refuses anything else, exit 78): maxShift 0..6 grid pixels (SEARCH / 2),
// maxScale 0..150 permille (half the scale steps' reach) and maxRoll 0..40 permille (below half the largest roll
// measured on synthetic scenes, 5°, 87 permille), and a reference whose every map has at least MIN_VALID_REGIONS regions
// holding at least MIN_PEAK reference edges each (otherwise no frame could be measured against it) and at most
// MAX_REFERENCE_EDGES = 2 × EDGE_BUDGET = 3476 edges in all: a map the reference rule builds stays below it (each of its
// edges is an edge in a strict majority of its group's frames, each frame about EDGE_BUDGET), and the measurement's
// cost grows with every reference edge (each counts matches over the whole rival reach at every scale step).
//
// Blob (one encoder, one decoder; its sha256 pins it in the spec):
//   reference  "parallax/view/edge_alignment_v1/reference/v3\n", u8 width (160), u8 height (90), u8 bins (8), u8 K
//              (1..3), then K maps of 160 × 90 bytes row-major: 0 (not a reference edge) or 1 + bin (1..8).
// A blob is exactly these bytes: anything else (another tag, other dimensions or bins, K outside 1..3, a missing or
// trailing byte, a value above 8, an edge on the grid's border, where no pixel has a gradient, two identical maps) is
// refused, so each reference has exactly one encoding.

import { aimMatches as aimViewMatches, ascii, type AimViewResult } from "@parallax/core";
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
  ViewBlobError,
  type Mask,
} from "./sobel-orientation";

/** A grid's edges: GRID_W × GRID_H bytes row-major, 0 or 1 + the pixel's orientation bin. */
export type EdgeMap = Uint8Array;
/** A reference: one map per appearance, 1..MAX_APPEARANCES of them, in order. */
export type AimReference = readonly EdgeMap[];

/** The most appearance maps a reference holds. */
export const MAX_APPEARANCES = 3;

/** The aim's own magnitude floor: above anything a flat picture's rounding alone can give (|gx|, |gy| ≤ 4). */
export const AIM_MAGNITUDE_FLOOR = 10;
/** The interior grid pixels (the only ones with a gradient). */
export const INTERIOR = (GRID_W - 2) * (GRID_H - 2);
/** A frame keeps its strongest ridge pixels down to the EDGE_BUDGET-th: 1/8 of the interior. */
export const EDGE_BUDGET = INTERIOR / 8;

export const REGION_W = 40;
export const REGION_H = 30;
export const REGIONS_X = GRID_W / REGION_W;
export const REGIONS_Y = GRID_H / REGION_H;
export const REGIONS = REGIONS_X * REGIONS_Y;
/** The scale steps, permille: the reference zoomed by each about the grid's centre. */
export const SCALES = [-300, -200, -100, 0, 100, 200, 300] as const;
/** The shift search's reach, grid pixels: a region's shift is in [-SEARCH, SEARCH]². */
export const SEARCH = 12;
/** The rival search's reach, grid pixels: rivals are sought in [-ALIAS_X, ALIAS_X] × [-ALIAS_Y, ALIAS_Y]. */
export const ALIAS_X = REGION_W;
export const ALIAS_Y = REGION_H;
/** A rival is at least this far (Chebyshev, grid pixels) from the peak. */
export const RIVAL_DISTANCE = 3;
/** The fewest matched edges a valid region's peak has. */
export const MIN_PEAK = 32;
/** A valid region's peak is distinct: RIVAL_DEN × rival ≤ RIVAL_NUM × peak. */
export const RIVAL_NUM = 3;
export const RIVAL_DEN = 4;
/** The fewest valid regions a measured frame has. */
export const MIN_VALID_REGIONS = 4;
/** A region agrees with a frame's model iff its shift is within this many grid pixels of the model's (Chebyshev). */
export const INLIER = 1;
/** Measured frames agree iff tx and ty are within AGREE_SHIFT, scale and roll within AGREE_PERMILLE of each other. */
export const AGREE_SHIFT = 1;
export const AGREE_PERMILLE = 17;
/** The most edges a reference map may hold: twice a frame's budget (see the file header). */
export const MAX_REFERENCE_EDGES = 2 * EDGE_BUDGET;
/** The largest tolerances a spec may pin. */
export const MAX_SHIFT_TOLERANCE = SEARCH / 2;
export const MAX_SCALE_TOLERANCE = 150;
export const MAX_ROLL_TOLERANCE = 40;

const PIXELS = GRID_W * GRID_H;
const SIDE_X = 2 * ALIAS_X + 1;
const SIDE_Y = 2 * ALIAS_Y + 1;

/** Integer floor of a / b for integers a and b > 0 far below 2^53 (exact: see sobel-orientation.ts div). */
const floorDiv = (a: number, b: number) => Math.floor(a / b);

/** round(num / den) for den > 0, a half rounded away from zero (symmetric: -x rounds to -round(x)); never -0. */
export const roundHalfAway = (num: number, den: number) =>
  num < 0 ? 0 - floorDiv(-2 * num + den, 2 * den) : floorDiv(2 * num + den, 2 * den);

/**
 * The neighbour steps along the gradient of each bin, for non-maximum suppression: bin 2k is the gradient direction
 * k × 45°, (1, 0), (1, 1), (0, 1), (-1, 1) for k = 0..3; an odd bin lies between two of them and uses both.
 */
const DIRECTIONS: readonly (readonly [number, number])[] = [
  [1, 0],
  [1, 1],
  [0, 1],
  [-1, 1],
];
const STEPS: readonly (readonly (readonly [number, number])[])[] = Array.from({ length: BINS }, (_, b) =>
  (b % 2 === 0 ? [b / 2] : [(b - 1) / 2, ((b + 1) / 2) % 4]).map((k) => DIRECTIONS[k]!),
);

/** Is grid pixel (x, y) interior (does it have a gradient)? */
const interior = (x: number, y: number) => x >= 1 && x <= GRID_W - 2 && y >= 1 && y <= GRID_H - 2;

/** The edge map of a width × height luma picture (160b × 90b): sparse, lighting-normalised edges. */
export function edgeMap(luma: Uint8Array, width: number, height: number): EdgeMap {
  const magnitude = new Uint16Array(PIXELS);
  const bins = new Uint8Array(PIXELS);
  forEachEdge(
    downscale(luma, width, height),
    (x, y, bin, m) => {
      magnitude[y * GRID_W + x] = m;
      bins[y * GRID_W + x] = bin;
    },
    AIM_MAGNITUDE_FLOOR,
  );
  // Ridges: along each of its bin's steps, a pixel is above the pixel behind it and at least the one ahead of it, both
  // interior (a border pixel has no gradient to compare with, so a pixel beside it is never a ridge across it).
  const ridge = new Uint16Array(PIXELS);
  let top = 0;
  for (let y = 1; y < GRID_H - 1; y++)
    for (let x = 1; x < GRID_W - 1; x++) {
      const p = y * GRID_W + x;
      const m = magnitude[p]!;
      if (m === 0) continue;
      const isRidge = STEPS[bins[p]!]!.every(
        ([sx, sy]) =>
          interior(x - sx, y - sy) &&
          interior(x + sx, y + sy) &&
          m > magnitude[p - sy * GRID_W - sx]! &&
          m >= magnitude[p + sy * GRID_W + sx]!,
      );
      if (isRidge) {
        ridge[p] = m;
        top = Math.max(top, m);
      }
    }
  // The rank floor: the EDGE_BUDGET-th largest ridge magnitude (every ridge if there are fewer); ties all kept.
  const histogram = new Uint32Array(top + 1);
  for (let p = 0; p < PIXELS; p++) if (ridge[p] !== 0) histogram[ridge[p]!]!++;
  let floor = top + 1;
  for (let kept = 0; floor > AIM_MAGNITUDE_FLOOR && kept < EDGE_BUDGET;) kept += histogram[--floor]!;
  const out = new Uint8Array(PIXELS);
  for (let p = 0; p < PIXELS; p++) if (ridge[p]! >= floor) out[p] = 1 + bins[p]!;
  return out;
}

const checkMap = (map: EdgeMap, what: string) => {
  if (map.length !== PIXELS) throw new Error(`${what} has ${map.length} pixels, not ${GRID_W}x${GRID_H}`);
};

/** One appearance's map from a group of frames' edge maps over a cell mask (see the file header). 1..65535 frames. */
export function buildAppearance(frames: readonly EdgeMap[], mask: Mask): EdgeMap {
  if (frames.length === 0 || frames.length > 65535)
    throw new Error(`an appearance needs 1..65535 frames, not ${frames.length}`);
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

/** The reference of 1..MAX_APPEARANCES groups of frames, one map per group in order (see the file header). */
export function buildAimReference(groups: readonly (readonly EdgeMap[])[], mask: Mask): EdgeMap[] {
  if (groups.length === 0 || groups.length > MAX_APPEARANCES)
    throw new Error(`a reference has 1..${MAX_APPEARANCES} appearances, not ${groups.length}`);
  return groups.map((frames) => buildAppearance(frames, mask));
}

/** A region's measured shift (see the file header). */
export type RegionShift = {
  region: number;
  /** The region's reference edges. */
  edges: number;
  dx: number;
  dy: number;
  /** Matched edges at (dx, dy), and the most at any shift RIVAL_DISTANCE or more away, to the alias reach. */
  peak: number;
  rival: number;
  valid: boolean;
};

/** A frame's or a window's aim: shift in grid pixels, scale and roll in permille (see the file header). */
export type AimFit = { tx: number; ty: number; scalePermille: number; rollPermille: number };

export type FrameAim = {
  /** The chosen scale step, its regions and how many are valid; the valid regions of every step, in SCALES order. */
  scale: number;
  regions: RegionShift[];
  validRegions: number;
  validByScale: number[];
  /** Valid regions within INLIER of the fitted model (0 when there is no model). */
  consensus: number;
  /** The model, or null: unmeasured. */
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
  const counts = new Uint32Array(SIDE_X * SIDE_Y);
  let edges = 0;
  for (let y = y0; y < y0 + REGION_H; y++)
    for (let x = x0; x < x0 + REGION_W; x++) {
      const r = reference[y * GRID_W + x]!;
      if (r === 0) continue;
      edges++;
      const bit = 1 << (r - 1);
      const [zx, zy] = [zoomed(x, GRID_W, sigma), zoomed(y, GRID_H, sigma)];
      // Shifts that land outside the grid match nothing: there is no frame there.
      const dxLo = Math.max(-ALIAS_X, -zx);
      const dxHi = Math.min(ALIAS_X, GRID_W - 1 - zx);
      for (let dy = Math.max(-ALIAS_Y, -zy); dy <= Math.min(ALIAS_Y, GRID_H - 1 - zy); dy++) {
        const row = (zy + dy) * GRID_W + zx;
        const at = (dy + ALIAS_Y) * SIDE_X + ALIAS_X;
        for (let dx = dxLo; dx <= dxHi; dx++) if (accept[row + dx]! & bit) counts[at + dx]!++;
      }
    }
  const count = (dx: number, dy: number) => counts[(dy + ALIAS_Y) * SIDE_X + dx + ALIAS_X]!;
  const best = { c: -1, dx: 0, dy: 0 };
  for (let dy = -SEARCH; dy <= SEARCH; dy++)
    for (let dx = -SEARCH; dx <= SEARCH; dx++)
      if (better(count(dx, dy), dx, dy, best)) Object.assign(best, { c: count(dx, dy), dx, dy });
  let rival = 0;
  for (let dy = -ALIAS_Y; dy <= ALIAS_Y; dy++)
    for (let dx = -ALIAS_X; dx <= ALIAS_X; dx++)
      if (Math.max(Math.abs(dx - best.dx), Math.abs(dy - best.dy)) >= RIVAL_DISTANCE)
        rival = Math.max(rival, count(dx, dy));
  const peak = best.c;
  return { region, edges, dx: best.dx, dy: best.dy, peak, rival, valid: validRegion(peak, rival) };
}

/** Is a region with this peak and rival valid (see the file header)? */
export const validRegion = (peak: number, rival: number) => peak >= MIN_PEAK && RIVAL_DEN * rival <= RIVAL_NUM * peak;

/** A region's centre relative to the grid's centre, grid pixels (+x right, +y down). */
export const regionCentre = (region: number): [number, number] => [
  (region % REGIONS_X) * REGION_W + REGION_W / 2 - GRID_W / 2,
  floorDiv(region, REGIONS_X) * REGION_H + REGION_H / 2 - GRID_H / 2,
];

/**
 * A similarity model of region shifts over unzoomed region centres P: shift(P) = (a·X - b·Y + tx, b·X + a·Y + ty) / den,
 * den > 0, all integers: a / den is the scale change and b / den the roll left after the scale step.
 */
export type Model = { a: number; b: number; tx: number; ty: number; den: number };

/** Is the region's shift within INLIER grid pixels of the model's at its centre (exact, Chebyshev)? */
export function inlier(m: Model, r: RegionShift): boolean {
  const [X, Y] = regionCentre(r.region);
  return (
    Math.abs(r.dx * m.den - (m.a * X - m.b * Y + m.tx)) <= INLIER * m.den &&
    Math.abs(r.dy * m.den - (m.b * X + m.a * Y + m.ty)) <= INLIER * m.den
  );
}

/** The model through two regions' shifts exactly. */
export function pairModel(r: RegionShift, s: RegionShift): Model {
  const [[X1, Y1], [X2, Y2]] = [regionCentre(r.region), regionCentre(s.region)];
  const [u, v, p, q] = [X2 - X1, Y2 - Y1, s.dx - r.dx, s.dy - r.dy];
  const den = u * u + v * v;
  const [a, b] = [p * u + q * v, q * u - p * v];
  return { a, b, tx: r.dx * den - (a * X1 - b * Y1), ty: r.dy * den - (b * X1 + a * Y1), den };
}

/** The least-squares model of two or more regions' shifts. */
export function leastSquaresModel(regions: readonly RegionShift[]): Model {
  const n = regions.length;
  if (n < 2) throw new Error(`a model needs two regions, not ${n}`);
  const centres = regions.map((r) => regionCentre(r.region));
  const [sx, sy] = [centres.reduce((t, [X]) => t + X, 0), centres.reduce((t, [, Y]) => t + Y, 0)];
  const [sdx, sdy] = [regions.reduce((t, r) => t + r.dx, 0), regions.reduce((t, r) => t + r.dy, 0)];
  let [d, a, b] = [0, 0, 0];
  regions.forEach((r, i) => {
    const [x, y] = [n * centres[i]![0] - sx, n * centres[i]![1] - sy];
    d += x * x + y * y;
    a += x * r.dx + y * r.dy;
    b += x * r.dy - y * r.dx;
  });
  // α = n·a / d and β = n·b / d; the translation makes the residuals sum to zero. Over the common denominator n·d:
  return {
    a: n * n * a,
    b: n * n * b,
    tx: d * sdx - n * a * sx + n * b * sy,
    ty: d * sdy - n * b * sx - n * a * sy,
    den: n * d,
  };
}

/**
 * The fit of a frame's regions measured at scale step `sigma` (see the file header): the consensus model of the valid
 * regions, or null (unmeasured) with fewer than MIN_VALID_REGIONS valid regions, no strict majority of them within
 * INLIER of the model, or a model whose scale is not positive.
 */
export function fitRegions(regions: readonly RegionShift[], sigma: number): { fit: AimFit | null; consensus: number } {
  const valid = regions.filter((r) => r.valid);
  if (valid.length < MIN_VALID_REGIONS) return { fit: null, consensus: 0 };
  let best: RegionShift[] = [];
  for (const [i, r] of valid.entries())
    for (const s of valid.slice(i + 1)) {
      const m = pairModel(r, s);
      const agreeing = valid.filter((t) => inlier(m, t));
      if (agreeing.length > best.length) best = agreeing;
    }
  const model = leastSquaresModel(best);
  const consensus = valid.filter((t) => inlier(model, t)).length;
  // The model's linear part is (1 + sigma / 1000 + a / den) I + (b / den) J; `scaled` is 1000 × den × its scale.
  const scaled = model.den * (1000 + sigma) + 1000 * model.a;
  if (2 * consensus <= valid.length || scaled <= 0) return { fit: null, consensus };
  return {
    fit: {
      tx: roundHalfAway(model.tx, model.den),
      ty: roundHalfAway(model.ty, model.den),
      scalePermille: sigma + roundHalfAway(1000 * model.a, model.den),
      rollPermille: roundHalfAway(1_000_000 * model.b, scaled),
    },
    consensus,
  };
}

/**
 * The scale step of a frame from its valid regions per step (in SCALES order): the most; on a tie the smallest |σ|,
 * then the smallest σ.
 */
export function chooseScale(validByScale: readonly number[]): (typeof SCALES)[number] {
  if (validByScale.length !== SCALES.length) throw new Error(`${validByScale.length} steps, not ${SCALES.length}`);
  let best = 0;
  validByScale.forEach((v, i) => {
    const [s, b] = [SCALES[i]!, SCALES[best]!];
    if (
      v > validByScale[best]! ||
      (v === validByScale[best]! && (Math.abs(s) < Math.abs(b) || (Math.abs(s) === Math.abs(b) && s < b)))
    )
      best = i;
  });
  return SCALES[best]!;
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
  const best = steps[SCALES.indexOf(chooseScale(steps.map((s) => s.valid)))]!;
  const { fit, consensus } = fitRegions(best.regions, best.sigma);
  return {
    scale: best.sigma,
    regions: best.regions,
    validRegions: best.valid,
    validByScale: steps.map((s) => s.valid),
    consensus,
    fit,
  };
}

export type WindowAim = {
  /** The window's aim, or null: unmeasured (see the file header). */
  fit: AimFit | null;
  measuredFrames: number;
  /** Whether every two measured frames agree (true with fewer than two). */
  agree: boolean;
  /** Per frame, in order. */
  validRegions: number[];
};

/** The value of largest magnitude, the positive one on a tie. */
const extreme = (xs: readonly number[]) =>
  xs.reduce((e, x) => (Math.abs(x) > Math.abs(e) || (Math.abs(x) === Math.abs(e) && x > e) ? x : e));

const spread = (xs: readonly number[]) => Math.max(...xs) - Math.min(...xs);

/** The window's aim from its frames' (see the file header). */
export function windowAim(frames: readonly FrameAim[]): WindowAim {
  if (frames.length === 0) throw new Error("a window needs frames");
  const fits = frames.flatMap((f) => (f.fit ? [f.fit] : []));
  const validRegions = frames.map((f) => f.validRegions);
  const of = (k: keyof AimFit) => fits.map((f) => f[k]);
  const agree =
    fits.length === 0 ||
    (spread(of("tx")) <= AGREE_SHIFT &&
      spread(of("ty")) <= AGREE_SHIFT &&
      spread(of("scalePermille")) <= AGREE_PERMILLE &&
      spread(of("rollPermille")) <= AGREE_PERMILLE);
  // All frames but one, and a strict majority (implied from three frames up; it keeps a window of one or two frames
  // from being measured from nothing or from half of it).
  const unmeasured = frames.length - fits.length;
  const measured = unmeasured <= 1 && 2 * fits.length > frames.length && agree;
  return {
    fit: measured
      ? {
          tx: extreme(of("tx")),
          ty: extreme(of("ty")),
          scalePermille: extreme(of("scalePermille")),
          rollPermille: extreme(of("rollPermille")),
        }
      : null,
    measuredFrames: fits.length,
    agree,
    validRegions,
  };
}

/**
 * The map a window uses, from its frames measured against each map (in the reference's order): the most measured
 * frames, then the most consensus regions over the measured frames, then the lowest index (see the file header).
 */
export function chooseReference(byMap: readonly (readonly FrameAim[])[]): number {
  if (byMap.length === 0) throw new Error("a reference has at least one map");
  const score = (frames: readonly FrameAim[]) => {
    const measured = frames.filter((f) => f.fit !== null);
    return [measured.length, measured.reduce((t, f) => t + f.consensus, 0)] as const;
  };
  let best = 0;
  byMap.forEach((frames, i) => {
    const [[m, c], [bm, bc]] = [score(frames), score(byMap[best]!)];
    if (m > bm || (m === bm && c > bc)) best = i;
  });
  return best;
}

export type AimResult = WindowAim & {
  /** The index of the map the window used, and how many frames measured against each map. */
  reference: number;
  measuredByMap: number[];
};

/** The aim of a window's pictures (width × height luma planes) against a reference (see the file header). */
export function aim(
  pictures: readonly Uint8Array[],
  width: number,
  height: number,
  reference: AimReference,
): AimResult {
  checkAppearances(reference.length, (m) => new Error(m));
  const maps = pictures.map((p) => edgeMap(p, width, height));
  const byMap = reference.map((r) => maps.map((m) => frameAim(m, r)));
  const chosen = chooseReference(byMap);
  return {
    ...windowAim(byMap[chosen]!),
    reference: chosen,
    measuredByMap: byMap.map((frames) => frames.filter((f) => f.fit !== null).length),
  };
}

export type AimTolerance = { maxShift: number; maxScale: number; maxRoll: number };

/** The window's aim as a Reading carries it (core's AimViewResult): measured or not, with the tolerances. */
export function aimViewResult(w: WindowAim, tolerance: AimTolerance): AimViewResult {
  const { maxShift, maxScale, maxRoll } = tolerance;
  return w.fit
    ? {
        kind: "edge_alignment_v1",
        measured: true,
        tx: w.fit.tx,
        ty: w.fit.ty,
        scale: w.fit.scalePermille,
        roll: w.fit.rollPermille,
        maxShift,
        maxScale,
        maxRoll,
      }
    : { kind: "edge_alignment_v1", measured: false, maxShift, maxScale, maxRoll };
}

/** Does the window's aim match within the tolerance? Unmeasured does not. The rule is core's (aimMatches). */
export const aimMatches = (w: WindowAim, tolerance: AimTolerance): boolean =>
  aimViewMatches(aimViewResult(w, tolerance));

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

const checkTolerance = (name: string, value: number, max: number) => {
  if (!Number.isInteger(value) || value < 0 || value > max)
    throw new EngineRefusal(`an edge_alignment_v1 ${name} must be 0..${max}, not ${value}`);
};

/**
 * Refuses what a spec may not pin (see the file header): a tolerance out of range (EngineRefusal), or a reference with
 * a map of fewer than MIN_VALID_REGIONS regions of at least MIN_PEAK edges or of more than MAX_REFERENCE_EDGES edges
 * (ViewBlobError).
 */
export function checkAim(reference: AimReference, { maxShift, maxScale, maxRoll }: AimTolerance): void {
  checkTolerance("maxShift", maxShift, MAX_SHIFT_TOLERANCE);
  checkTolerance("maxScale", maxScale, MAX_SCALE_TOLERANCE);
  checkTolerance("maxRoll", maxRoll, MAX_ROLL_TOLERANCE);
  checkAppearances(reference.length, (m) => new ViewBlobError(m));
  reference.forEach((map, i) => {
    const edges = regionEdges(map);
    const total = edges.reduce((t, n) => t + n, 0);
    if (total > MAX_REFERENCE_EDGES)
      throw new ViewBlobError(
        `reference map ${i} has ${total} edges, edge_alignment_v1 allows at most ${MAX_REFERENCE_EDGES}`,
      );
    const usable = edges.filter((n) => n >= MIN_PEAK).length;
    if (usable < MIN_VALID_REGIONS)
      throw new ViewBlobError(
        `reference map ${i} has ${usable} regions of at least ${MIN_PEAK} edges, edge_alignment_v1 needs ` +
          `${MIN_VALID_REGIONS}`,
      );
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Blob

export const AIM_REFERENCE_TAG = ascii("parallax/view/edge_alignment_v1/reference/v3\n");
const HEAD = AIM_REFERENCE_TAG.length + 4;

/** Refuses a count of appearance maps outside 1..MAX_APPEARANCES. */
function checkAppearances(k: number | undefined, error: (message: string) => Error): void {
  if (k === undefined || !Number.isInteger(k) || k < 1 || k > MAX_APPEARANCES)
    throw error(`a reference has 1..${MAX_APPEARANCES} appearance maps, not ${k}`);
}

/** The first border pixel holding an edge, or -1. */
const borderEdge = (map: EdgeMap) => {
  for (let p = 0; p < PIXELS; p++) {
    const [x, y] = [p % GRID_W, floorDiv(p, GRID_W)];
    if (map[p] !== 0 && (x === 0 || y === 0 || x === GRID_W - 1 || y === GRID_H - 1)) return p;
  }
  return -1;
};

function checkReference(reference: AimReference, error: (message: string) => Error): void {
  checkAppearances(reference.length, error);
  reference.forEach((map, i) => {
    if (map.length !== PIXELS) throw error(`reference map ${i} has ${map.length} pixels, not ${PIXELS}`);
    const over = map.findIndex((v) => v > BINS);
    if (over >= 0) throw error(`reference map ${i} pixel ${over} is ${map[over]}, not 0..${BINS}`);
    const edge = borderEdge(map);
    if (edge >= 0) throw error(`reference map ${i} pixel ${edge} is on the grid's border, where nothing is an edge`);
    const same = reference.findIndex((other, j) => j < i && other.every((v, p) => v === map[p]));
    if (same >= 0) throw error(`reference maps ${same} and ${i} are identical`);
  });
}

export function encodeAimReference(reference: AimReference): Uint8Array {
  checkReference(reference, (m) => new Error(m));
  const out = new Uint8Array(HEAD + reference.length * PIXELS);
  out.set(AIM_REFERENCE_TAG);
  out.set([GRID_W, GRID_H, BINS, reference.length], AIM_REFERENCE_TAG.length);
  reference.forEach((map, i) => out.set(map, HEAD + i * PIXELS));
  return out;
}

export function decodeAimReference(bytes: Uint8Array): EdgeMap[] {
  const tag = AIM_REFERENCE_TAG;
  if (bytes.length < tag.length || !tag.every((x, i) => bytes[i] === x))
    throw new ViewBlobError("not an edge_alignment_v1 reference (wrong tag)");
  const [w, h, bins, k] = [bytes[tag.length], bytes[tag.length + 1], bytes[tag.length + 2], bytes[tag.length + 3]];
  if (w !== GRID_W || h !== GRID_H || bins !== BINS)
    throw new ViewBlobError(
      `a reference of ${w}x${h} pixels, ${bins} bins; edge_alignment_v1 has ${GRID_W}x${GRID_H}, ${BINS}`,
    );
  checkAppearances(k, (m) => new ViewBlobError(m));
  if (bytes.length !== HEAD + k! * PIXELS)
    throw new ViewBlobError(`a reference of ${k} maps has ${HEAD + k! * PIXELS} bytes, not ${bytes.length}`);
  const reference = Array.from({ length: k! }, (_, i) => bytes.slice(HEAD + i * PIXELS, HEAD + (i + 1) * PIXELS));
  checkReference(reference, (m) => new ViewBlobError(m));
  return reference;
}
