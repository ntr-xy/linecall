// edge_alignment_v1 on synthetic pictures and constructed edge maps: sparse edges (the magnitude floor, non-maximum
// suppression, the rank budget), the reference rule and its mask, measured shifts (exact, to the search boundary, and
// unmeasured beyond it), zooms and rolls, the alias guard, featureless and masked pictures, the region rules, the
// similarity fit and its consensus, the window's agreement rule, determinism, and the blob with every refusal. Every
// review finding of slice 2b is pinned in both directions. No decoding here.

import { describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ascii } from "@parallax/core";
import {
  aim,
  AIM_MAGNITUDE_FLOOR,
  AIM_REFERENCE_TAG,
  aimMatches,
  buildAimReference,
  buildAppearance,
  checkAim,
  chooseReference,
  chooseScale,
  decodeAimReference,
  EDGE_BUDGET,
  edgeMap,
  encodeAimReference,
  fitRegions,
  frameAim,
  MIN_PEAK,
  regionEdges,
  REGIONS,
  roundHalfAway,
  validRegion,
  windowAim,
  zoomed,
  type AimFit,
  type EdgeMap,
  type FrameAim,
  type RegionShift,
} from "../src/edge-alignment";
import { EngineRefusal } from "../src/errors";
import { CELLS, CELLS_X, encodeReference, GRID_H, GRID_W, normalize, ViewBlobError } from "../src/sobel-orientation";
import { blockTexture, pixelNoise, translate, uniform, xorshift32, zoom } from "../src/view-calibration";
import { loadBlob, storeBlob } from "../src/view";

const W = 1280;
const H = 720;
const sha = (b: Uint8Array) => new Bun.CryptoHasher("sha256").update(b).digest("hex");
const ALL: boolean[] = new Array(CELLS).fill(true);
const edgesOf = (m: EdgeMap) => [...m.keys()].filter((p) => m[p] !== 0);

/** A street-like synthetic scene: 400 random rectangles of random levels on grey, from a fixed seed. */
function scene(seed: number): Uint8Array {
  const next = xorshift32(seed);
  const p = new Uint8Array(W * H).fill(96);
  for (let k = 0; k < 400; k++) {
    const [w, h] = [16 + (next() % 144), 16 + (next() % 144)];
    const [x0, y0, v] = [next() % W, next() % H, next() >>> 24];
    for (let y = y0; y < Math.min(H, y0 + h); y++) p.fill(v, y * W + x0, y * W + Math.min(W, x0 + w));
  }
  return p;
}
/** A picture whose pixel (x, y) is f(x, y). */
const picture = (f: (x: number, y: number) => number) =>
  Uint8Array.from({ length: W * H }, (_, i) => f(i % W, Math.floor(i / W)));
/** The picture rolled by `degrees` about its centre (clockwise on screen, y down), nearest pixel, black outside. */
function roll(p: Uint8Array, degrees: number): Uint8Array {
  const [c, s] = [Math.cos((degrees * Math.PI) / 180), Math.sin((degrees * Math.PI) / 180)];
  return picture((x, y) => {
    const [X, Y] = [x - W / 2 + 0.5, y - H / 2 + 0.5];
    const [sx, sy] = [Math.floor(c * X + s * Y + W / 2), Math.floor(-s * X + c * Y + H / 2)];
    return sx >= 0 && sx < W && sy >= 0 && sy < H ? p[sy * W + sx]! : 0;
  });
}
const P = scene(7);
const REF = buildAppearance([edgeMap(P, W, H)], ALL);
const shifted = (dx: number, dy: number, p = P) => translate({ luma: p, width: W, height: H }, dx, dy);
const measure = (picture: Uint8Array, reference = REF) => frameAim(edgeMap(picture, W, H), reference);
const LOOSE = { maxShift: 6, maxScale: 150, maxRoll: 40 };

describe("sparse edges", () => {
  test("a step edge is one pixel wide: of the two-pixel Sobel plateau, the first along the gradient survives", () => {
    // A vertical step between grid columns 79 and 80 (bin 0, step (1, 0)); a horizontal one between rows 44 and 45
    // (bin 4, step (0, 1)); a diagonal one (bin 2, step (1, 1)): one pixel per row in each.
    const vertical = edgesOf(
      edgeMap(
        picture((x) => (x < 640 ? 16 : 235)),
        W,
        H,
      ),
    );
    expect(vertical.length).toBe(GRID_H - 2);
    expect(vertical.every((p) => p % GRID_W === 79)).toBe(true);
    const horizontal = edgeMap(
      picture((_, y) => (y < 360 ? 16 : 235)),
      W,
      H,
    );
    expect(edgesOf(horizontal).length).toBe(GRID_W - 2);
    expect(edgesOf(horizontal).every((p) => Math.floor(p / GRID_W) === 44 && horizontal[p] === 5)).toBe(true);
    // A diagonal step (bin 2, step (1, 1)): the boundary passes between two anti-diagonals, so a row keeps two pixels
    // half a pixel apart across the edge, never a blob along the gradient.
    const diagonal = edgeMap(
      picture((x, y) => (x + y < 1000 ? 16 : 235)),
      W,
      H,
    );
    expect(edgesOf(diagonal).length).toBe(172);
    expect(edgesOf(diagonal).every((p) => diagonal[p] === 3)).toBe(true);
    for (const p of edgesOf(diagonal))
      expect([p, diagonal[p + GRID_W + 1], diagonal[p - GRID_W - 1]]).toEqual([p, 0, 0]);
  });

  test("an odd bin's edge is thin too; a uniform ramp has no ridge at all", () => {
    // A ramp of 2 grid levels per grid row (m = 16 everywhere, above the floor): nothing is strictly above the pixel
    // behind it, and a pixel beside the border (which has no gradient) is no ridge across it.
    expect(
      edgesOf(
        edgeMap(
          picture((_, y) => Math.floor(y / 4)),
          W,
          H,
        ),
      ),
    ).toEqual([]);
    // A step whose gradient is at 22.5° (bin 1, steps (1, 0) and (1, 1)): one edge in each row it crosses.
    const slanted = edgeMap(
      picture((x, y) => (x - 640 + 0.414 * (y - 360) < 0 ? 16 : 235)),
      W,
      H,
    );
    const rows = edgesOf(slanted).map((p) => Math.floor(p / GRID_W));
    expect([edgesOf(slanted).length, new Set(rows).size]).toEqual([86, 86]);
    expect(edgesOf(slanted).every((p) => slanted[p] === 2)).toBe(true);
  });

  test("the magnitude floor: a step of 2 grid levels (m = 8) is no edge, 3 levels (m = 12) is", () => {
    expect(AIM_MAGNITUDE_FLOOR).toBe(10);
    expect(
      edgesOf(
        edgeMap(
          picture((x) => (x < 640 ? 100 : 102)),
          W,
          H,
        ),
      ),
    ).toEqual([]);
    expect(
      edgesOf(
        edgeMap(
          picture((x) => (x < 640 ? 100 : 103)),
          W,
          H,
        ),
      ).length,
    ).toBe(GRID_H - 2);
  });

  test("the rank budget keeps the strongest ridges down to the 1738th, every tie at the cut-off included", () => {
    expect(EDGE_BUDGET).toBe(1738);
    // 19 raised blocks of 4 grid columns (grid columns 8k + 4 .. 8k + 7), block k raised by 8 + 4k levels: two steps of
    // 88 ridge pixels each per block. 1738 / 176 = 9.9, so the 10 strongest blocks (k = 9..18) are kept, the tenth's
    // second step tying the cut-off: 1760 edges, every one in a block k ≥ 9.
    const blocks = picture((x) => {
      const c = Math.floor(x / 8);
      return Math.floor(c / 4) % 2 === 1 && c < 156 ? 20 + 8 + 4 * Math.floor(c / 8) : 20;
    });
    const kept = edgesOf(edgeMap(blocks, W, H));
    expect(kept.length).toBe(1760);
    // Block k's steps leave ridges on grid columns 8k + 3 (rising) and 8k + 7 (falling): k = (column - 3) div 8.
    const blockOf = (p: number) => Math.floor(((p % GRID_W) - 3) / 8);
    expect(new Set(kept.map(blockOf))).toEqual(new Set([9, 10, 11, 12, 13, 14, 15, 16, 17, 18]));
    expect(kept.every((p) => [3, 7].includes((p % GRID_W) % 8))).toBe(true);
  });

  test("lighting-normalised: a dark, low-contrast copy of a scene keeps the same budget of the same edges", () => {
    const bright = edgeMap(P, W, H);
    const dark = edgeMap(
      P.map((v) => Math.floor(v / 4)),
      W,
      H,
    );
    expect(edgesOf(bright).length).toBeGreaterThanOrEqual(EDGE_BUDGET);
    expect(edgesOf(bright).length).toBeLessThan(EDGE_BUDGET + 50);
    expect(edgesOf(dark).length).toBeGreaterThanOrEqual(EDGE_BUDGET);
    const common = edgesOf(bright).filter((p) => dark[p] !== 0).length;
    expect(common / edgesOf(bright).length).toBeGreaterThan(0.85);
    // The dark copy measures against the bright picture's reference as unmoved.
    expect(frameAim(dark, REF).fit).toEqual({ tx: 0, ty: 0, scalePermille: 0, rollPermille: 0 });
  });

  test("density: an eighth of the interior, every region holding several times MIN_PEAK", () => {
    expect(edgesOf(REF).length).toBe(1738);
    expect(regionEdges(REF)).toEqual([97, 159, 146, 148, 133, 155, 180, 188, 147, 126, 141, 118]);
  });
});

describe("the reference", () => {
  test("a reference edge is an edge in a strict majority of the frames, in its commonest bin, lowest on a tie", () => {
    const map = (values: Record<number, number>) => {
      const m = new Uint8Array(GRID_W * GRID_H);
      for (const [p, v] of Object.entries(values)) m[Number(p)] = v;
      return m;
    };
    const p = 5 * GRID_W + 5;
    const ref = (...frames: EdgeMap[]) => buildAppearance(frames, ALL)[p];
    expect(ref(map({ [p]: 3 }), map({ [p]: 3 }), map({}))).toBe(3); // 2 of 3
    expect(ref(map({ [p]: 3 }), map({}))).toBe(0); // 1 of 2 is no majority
    expect(ref(map({ [p]: 3 }), map({ [p]: 5 }), map({ [p]: 5 }))).toBe(5); // commonest bin
    expect(ref(map({ [p]: 6 }), map({ [p]: 2 }), map({ [p]: 4 }))).toBe(2); // a three-way tie: lowest
    expect(ref(map({ [p]: 6 }), map({ [p]: 2 }), map({ [p]: 6 }), map({ [p]: 2 }))).toBe(2);
    // Pixel (5, 5) is in cell 0: masked out, it is never a reference edge.
    const off = ALL.map((_, c) => c !== 0);
    expect(buildAppearance([map({ [p]: 3 })], off)[p]).toBe(0);
    expect(() => buildAppearance([], ALL)).toThrow();
    expect(() => buildAppearance([map({})], ALL.slice(1))).toThrow();
    expect(() => buildAppearance([new Uint8Array(10)], ALL)).toThrow();
  });

  test("a reference is one map per group of frames, 1 to 3 groups, in the groups' order", () => {
    const [a, b] = [edgeMap(P, W, H), edgeMap(scene(11), W, H)];
    const two = buildAimReference([[a], [b, b, a]], ALL);
    expect(two).toEqual([buildAppearance([a], ALL), buildAppearance([b, b, a], ALL)]);
    expect(buildAimReference([[a, a, b]], ALL)).toEqual([buildAppearance([a, a, b], ALL)]);
    expect(() => buildAimReference([], ALL)).toThrow(/1\.\.3 appearances, not 0/);
    expect(() => buildAimReference([[a], [b], [a], [b]], ALL)).toThrow(/1\.\.3 appearances, not 4/);
    expect(() => buildAimReference([[a], []], ALL)).toThrow(/1\.\.65535 frames, not 0/);
  });
});

describe("measured on synthetic scenes", () => {
  test("the same picture: (0, 0, 0, 0), every region valid and in consensus", () => {
    const f = measure(P);
    expect(f.fit).toEqual({ tx: 0, ty: 0, scalePermille: 0, rollPermille: 0 });
    expect([f.scale, f.validRegions, f.consensus]).toEqual([0, REGIONS, REGIONS]);
  });

  test("a shift by whole grid pixels is recovered exactly, ±2, ±4, ±8 and to the search boundary ±12", () => {
    // 8 px at 720p is one grid pixel; the content moves by (dx, dy).
    for (const [dx, dy] of [
      [16, 0],
      [-16, 0],
      [0, 32],
      [0, -32],
      [64, 0],
      [-64, 0],
      [0, 64],
      [0, -64],
      [64, -64],
      [24, -16],
      [96, 0],
      [-96, 96],
      [0, -96],
    ] as const)
      expect([dx, dy, measure(shifted(dx, dy)).fit]).toEqual([
        dx,
        dy,
        { tx: dx / 8, ty: dy / 8, scalePermille: 0, rollPermille: 0 },
      ]);
  });

  test("a shift beyond the search (13 to 40 grid pixels) is unmeasured, not measured at the boundary", () => {
    for (const [dx, dy] of [
      [104, 0],
      [-128, 0],
      [160, 0],
      [0, 136],
      [200, 0],
      [-256, 0],
      [320, 0],
    ] as const) {
      const f = measure(shifted(dx, dy));
      expect([dx, dy, f.fit]).toEqual([dx, dy, null]);
    }
  });

  test("zooms 1.1× and 1.25× are measured on two scenes, the shift staying 0", () => {
    for (const p of [P, scene(11)]) {
      const reference = buildAppearance([edgeMap(p, W, H)], ALL);
      const z11 = measure(zoom({ luma: p, width: W, height: H }, 11, 10), reference).fit!;
      const z125 = measure(zoom({ luma: p, width: W, height: H }, 5, 4), reference).fit!;
      expect(Math.abs(z11.scalePermille - 100)).toBeLessThanOrEqual(10);
      expect(Math.abs(z125.scalePermille - 250)).toBeLessThanOrEqual(25);
      for (const f of [z11, z125])
        expect([Math.abs(f.tx) <= 1, Math.abs(f.ty) <= 1, Math.abs(f.rollPermille) <= 5]).toEqual([true, true, true]);
    }
  });

  test("a roll is measured (1000 × tan), not read as aligned; beyond 5° it is unmeasured", () => {
    const rolled = (degrees: number) => measure(roll(P, degrees)).fit;
    const tan = (degrees: number) => 1000 * Math.tan((degrees * Math.PI) / 180);
    for (const [degrees, slack] of [
      [1, 3],
      [2, 3],
      [3, 3],
      [-2, 3],
      [5, 15],
      [-5, 15],
    ] as const) {
      const f = rolled(degrees)!;
      expect([degrees, Math.abs(f.rollPermille - tan(degrees)) <= slack]).toEqual([degrees, true]);
      expect([Math.abs(f.tx) <= 1, Math.abs(f.ty) <= 1, Math.abs(f.scalePermille) <= 10]).toEqual([true, true, true]);
    }
    expect(rolled(7)).toBeNull();
    // Under a tight maxRoll even 1° fails; a looser one admits 2° but not 3°.
    const window = (degrees: number) => {
      const f = measure(roll(P, degrees));
      return windowAim([f, f, f, f, f]);
    };
    expect(aimMatches(window(0), { maxShift: 0, maxScale: 0, maxRoll: 0 })).toBe(true);
    expect(aimMatches(window(1), { maxShift: 0, maxScale: 10, maxRoll: 10 })).toBe(false);
    expect(aimMatches(window(2), { maxShift: 1, maxScale: 10, maxRoll: 40 })).toBe(true);
    expect(aimMatches(window(3), { maxShift: 1, maxScale: 10, maxRoll: 40 })).toBe(false);
  });

  test("a lattice of period 160×128 px, as is or shifted by one period, is unmeasured: every region has an alias", () => {
    const lattice = picture((x, y) => (x % 160 < 80 && y % 128 < 64 ? 200 : 60));
    const reference = buildAppearance([edgeMap(lattice, W, H)], ALL);
    for (const [dx, dy] of [
      [0, 0],
      [160, 0],
      [160, 128],
      [0, 128],
    ] as const) {
      const f = measure(shifted(dx, dy, lattice), reference);
      expect([dx, dy, f.fit, f.validRegions]).toEqual([dx, dy, null, 0]);
      expect(f.regions.filter((r) => r.edges > 0).every((r) => r.rival >= r.peak)).toBe(true);
    }
  });

  test("black, flat, noise, block textures and another scene are unmeasured, and do not match", () => {
    for (const p of [
      uniform(W, H, 0),
      uniform(W, H, 128),
      pixelNoise(W, H, 3),
      blockTexture(W, H, 16, 3),
      blockTexture(W, H, 8, 4),
      scene(99),
    ]) {
      const f = measure(p);
      expect(f.fit).toBeNull();
      expect(f.validRegions).toBeLessThan(4);
      const w = windowAim([f, f, f, f, f]);
      expect(w.fit).toBeNull();
      expect(aimMatches(w, LOOSE)).toBe(false);
    }
  });

  test("per-pixel noise does not move the measurement", () => {
    const next = xorshift32(3);
    const noisy = P.map((v) => Math.max(0, Math.min(255, v + ((next() >>> 24) % 41) - 20)));
    expect(measure(noisy).fit).toEqual({ tx: 0, ty: 0, scalePermille: 0, rollPermille: 0 });
  });

  test("a mostly-masked reference cannot measure, and the spec may not pin it", () => {
    // Only the cells of regions 0, 1 and 2 (cell rows 0..2, columns 0..11) are in the mask.
    const mask = ALL.map((_, c) => Math.floor(c / CELLS_X) < 3 && c % CELLS_X < 12);
    const ref = buildAppearance([edgeMap(P, W, H)], mask);
    expect(regionEdges(ref).map((n) => n > 0)).toEqual([...[true, true, true], ...new Array(9).fill(false)]);
    const f = measure(P, ref);
    expect([f.validRegions, f.fit]).toEqual([3, null]);
    expect(() => checkAim([ref], { maxShift: 2, maxScale: 50, maxRoll: 10 })).toThrow(ViewBlobError);
    expect(() => checkAim([ref], { maxShift: 2, maxScale: 50, maxRoll: 10 })).toThrow(
      /map 0 has 3 regions of at least 32 edges/,
    );
    // Every map must be measurable, not just one of them.
    expect(() => checkAim([REF, ref], { maxShift: 2, maxScale: 50, maxRoll: 10 })).toThrow(
      /map 1 has 3 regions of at least 32 edges/,
    );
  });

  test("an overlay over half the regions that stays put: unmeasured unmasked (no majority), the move masked", () => {
    // An opaque overlay over regions 0..5 (the top row and the first two of the middle row) that does not move when
    // the scene does. Unmasked, six regions say (0, 0) and six say (8, 0): no model has a majority. Masked, the six
    // that see the scene measure the move.
    const overlay = scene(99);
    const inOverlay = (x: number, y: number) => y < 240 || (y < 480 && x < 640);
    const withOverlay = (p: Uint8Array) => p.map((v, i) => (inOverlay(i % W, Math.floor(i / W)) ? overlay[i]! : v));
    const reference = edgeMap(withOverlay(P), W, H);
    const frame = withOverlay(shifted(64, 0));
    const mask = ALL.map((_, c) => !inOverlay((c % CELLS_X) * 80, Math.floor(c / CELLS_X) * 80));
    expect(measure(frame, buildAppearance([reference], ALL)).fit).toBeNull();
    const masked = measure(frame, buildAppearance([reference], mask));
    expect(masked.regions.slice(0, 6).map((r) => r.edges)).toEqual([0, 0, 0, 0, 0, 0]);
    expect(masked.fit).toEqual({ tx: 8, ty: 0, scalePermille: 0, rollPermille: 0 });
  });

  test("a window of pictures: measured from all but one of its frames, all agreeing", () => {
    const black = uniform(W, H, 0);
    const moved = shifted(64, 0);
    const four = aim([black, moved, moved, moved, moved], W, H, [REF]);
    expect(four).toEqual({
      fit: { tx: 8, ty: 0, scalePermille: 0, rollPermille: 0 },
      measuredFrames: 4,
      agree: true,
      validRegions: [0, 12, 12, 12, 12],
      reference: 0,
      measuredByMap: [4],
    });
    expect(aimMatches(four, LOOSE)).toBe(false);
    const three = aim([black, moved, moved, black, moved], W, H, [REF]);
    expect([three.fit, three.measuredFrames, three.agree]).toEqual([null, 3, true]);
    expect(aimMatches(aim([P, P, P, P, P], W, H, [REF]), { maxShift: 0, maxScale: 0, maxRoll: 0 })).toBe(true);
    const two = aim([black, moved, black, black, P], W, H, [REF]);
    expect([two.fit, two.measuredFrames]).toEqual([null, 2]);
    // Two frames moved by 8 among three unmoved: the frames disagree, so the window is unmeasured, not "unmoved".
    const split = aim([P, moved, P, moved, P], W, H, [REF]);
    expect([split.fit, split.measuredFrames, split.agree]).toEqual([null, 5, false]);
    expect(aimMatches(split, LOOSE)).toBe(false);
    // With one map, the window is exactly windowAim over the frames measured against it.
    const pictures = [black, moved, P, moved, moved];
    const { reference, measuredByMap, ...window } = aim(pictures, W, H, [REF]);
    expect([reference, measuredByMap]).toEqual([0, [4]]);
    expect(window).toEqual(windowAim(pictures.map((p) => measure(p))));
    expect(() => aim(pictures, W, H, [])).toThrow(/1\.\.3 appearance maps, not 0/);
  });

  test("a camera that jumps mid-window cannot hide in two unmeasured frames: all frames but one must measure", () => {
    // Three aligned frames, then a jump beyond the search (160 px, 20 grid pixels): the last two frames are
    // unmeasured, not disagreeing. Under a strict majority the window measured as aligned and passed.
    const jumped = shifted(160, 0);
    const beyond = aim([P, P, P, jumped, jumped], W, H, [REF]);
    expect([beyond.measuredFrames, beyond.agree, beyond.fit]).toEqual([3, true, null]);
    expect(aimMatches(beyond, LOOSE)).toBe(false);
    // Four aligned frames and one unmeasured one still measure as aligned.
    const four = aim([P, P, uniform(W, H, 0), P, P], W, H, [REF]);
    expect([four.measuredFrames, four.fit]).toEqual([4, { tx: 0, ty: 0, scalePermille: 0, rollPermille: 0 }]);
    expect(aimMatches(four, { maxShift: 0, maxScale: 0, maxRoll: 0 })).toBe(true);
    // A jump within the search (64 px) leaves its frames measured and disagreeing: still unmeasured.
    const within = aim([P, P, P, shifted(64, 0), shifted(64, 0)], W, H, [REF]);
    expect([within.measuredFrames, within.agree, within.fit]).toEqual([5, false, null]);
  });

  test("several maps: a moved scene fails against every order of them; frames never mix maps", () => {
    // A dark, low-contrast copy of the scene keeps other edges (the rank budget): a second appearance of it.
    const dark = (p: Uint8Array) => p.map((v) => Math.floor(v / 4) + (v > 200 ? 40 : 0));
    const DARK = buildAppearance([edgeMap(dark(P), W, H)], ALL);
    const OTHER = buildAppearance([edgeMap(scene(99), W, H)], ALL);
    const moved = shifted(64, 0);
    for (const reference of [
      [REF, DARK],
      [DARK, REF],
      [OTHER, REF],
      [REF, OTHER, DARK],
    ]) {
      const w = aim([moved, moved, dark(moved), moved, dark(moved)], W, H, reference);
      expect([w.fit?.tx, aimMatches(w, LOOSE)]).toEqual([8, false]);
    }
    // Against [OTHER, REF] the window uses map 1, every one of its frames measured there.
    const chosen = aim([moved, moved, moved, moved, moved], W, H, [OTHER, REF]);
    expect([chosen.reference, chosen.measuredByMap, chosen.fit]).toEqual([
      1,
      [0, 5],
      { tx: 8, ty: 0, scalePermille: 0, rollPermille: 0 },
    ]);
    // Three aligned frames and two moved ones are never split between maps (aligned against one, the moved ones
    // unmeasured against it but "explained" by the other): every frame is read against the one chosen map, which
    // sees all five, and they disagree.
    const mixed = aim([P, P, P, dark(moved), dark(moved)], W, H, [REF, DARK]);
    expect([mixed.measuredByMap, mixed.measuredFrames, mixed.agree, mixed.fit]).toEqual([[5, 5], 5, false, null]);
    // Two frames measured only against one map and two only against the other are two frames each, not four: too
    // few against either map, so the window is unmeasured.
    const black = uniform(W, H, 0);
    const halves = aim([P, P, scene(99), scene(99), black], W, H, [REF, OTHER]);
    expect([halves.measuredByMap, halves.reference, halves.fit]).toEqual([[2, 2], 0, null]);
    // Three frames against the chosen map and two moved ones measured only against the other: the window reads the
    // chosen map's three, not a mixture, and three of five are too few: unmeasured.
    const three = aim([P, P, P, shifted(64, 0, scene(99)), shifted(64, 0, scene(99))], W, H, [REF, OTHER]);
    expect([three.measuredByMap, three.reference, three.measuredFrames, three.fit]).toEqual([[3, 2], 0, 3, null]);
  }, 30_000); // six windows of five frames against two or three maps each: seconds of CPU

  test("deterministic, and pinned", () => {
    const vector = [
      measure(shifted(64, -64)),
      measure(zoom({ luma: P, width: W, height: H }, 11, 10)),
      measure(zoom({ luma: P, width: W, height: H }, 5, 4)),
      measure(scene(99)),
    ];
    expect(JSON.stringify(vector)).toBe(JSON.stringify([measure(shifted(64, -64)), ...vector.slice(1)]));
    expect(sha(encodeAimReference([REF]))).toBe("544eaee6ff97969854753c6fdcf3f62dc0ece438eaf5ca24998a868a4a3abb75");
    expect(sha(new TextEncoder().encode(JSON.stringify(vector)))).toBe(
      "c4abfe9029c815f9b50335dc802ac10f6bbc68727d20a81588922a164fd483f0",
    );
  });
});

describe("region rules on constructed edge maps", () => {
  /**
   * Sparse reference edges, all bin 0, 40 in every region at least 3 grid pixels apart (Chebyshev) and 3 from the
   * grid's border, so that at any shift of length ≤ 2 no edge meets another.
   */
  const R = (() => {
    const next = xorshift32(12345);
    const m = new Uint8Array(GRID_W * GRID_H);
    const taken: [number, number][] = [];
    for (let region = 0; region < REGIONS; region++) {
      const [x0, y0] = [(region % 4) * 40, Math.floor(region / 4) * 30];
      let placed = 0;
      while (placed < 40) {
        const [x, y] = [x0 + (next() % 40), y0 + (next() % 30)];
        if (x < 3 || y < 3 || x > GRID_W - 4 || y > GRID_H - 4) continue;
        if (taken.some(([a, b]) => Math.max(Math.abs(a - x), Math.abs(b - y)) < 3)) continue;
        taken.push([x, y]);
        m[y * GRID_W + x] = 1;
        placed++;
      }
    }
    return m;
  })();
  /** A frame with R's edges at each of the offsets (wherever they land inside the grid). */
  const copies = (...offsets: [number, number][]) => {
    const m = new Uint8Array(GRID_W * GRID_H);
    for (let p = 0; p < m.length; p++)
      if (R[p])
        for (const [dx, dy] of offsets) {
          const [x, y] = [(p % GRID_W) + dx, Math.floor(p / GRID_W) + dy];
          if (x >= 0 && x < GRID_W && y >= 0 && y < GRID_H) m[y * GRID_W + x] = 1;
        }
    return m;
  };
  const shiftOf = (frame: EdgeMap) => {
    const f = frameAim(frame, R);
    expect(f.validRegions).toBe(REGIONS);
    return [f.fit!.tx, f.fit!.ty];
  };

  test("a tie goes to the smallest |dx| + |dy|, then the smallest dx, then the smallest dy", () => {
    expect(shiftOf(copies([0, 0]))).toEqual([0, 0]);
    expect(shiftOf(copies([0, 0], [-1, 0]))).toEqual([0, 0]); // not the lexicographically smaller (-1, 0)
    expect(shiftOf(copies([1, 0], [-1, 0]))).toEqual([-1, 0]);
    expect(shiftOf(copies([1, 0], [0, 1]))).toEqual([0, 1]); // dx before dy, not the scan order
    expect(shiftOf(copies([0, 1], [0, -1]))).toEqual([0, -1]);
  });

  test("a rival is 3 or more grid pixels from the peak: a copy 2 away is the peak's shoulder, 3 away a rival", () => {
    expect(shiftOf(copies([0, 0], [2, 0]))).toEqual([0, 0]);
    const f = frameAim(copies([0, 0], [3, 0]), R);
    expect(f.regions.every((r) => r.peak === r.rival && !r.valid)).toBe(true);
    expect(f.fit).toBeNull();
  });

  test("the alias guard: a copy beyond the search but within a region's size is a rival; beyond it, not", () => {
    // A second copy of every edge 20 grid pixels right (an alias of a structure repeating every 20), 40 left, 25 or 30
    // down. Every region whose edges all land inside the grid at that shift sees a rival as high as its peak and is
    // void (a whole periodic picture, every region covered, is unmeasured: the lattice above).
    const landsInside = (region: number, [dx, dy]: [number, number]) =>
      [...R.keys()].every((p) => {
        const [x, y] = [p % GRID_W, Math.floor(p / GRID_W)];
        const inRegion = Math.floor(y / 30) * 4 + Math.floor(x / 40) === region;
        return !R[p] || !inRegion || (x + dx >= 0 && x + dx < GRID_W && y + dy >= 0 && y + dy < GRID_H);
      });
    for (const alias of [
      [20, 0],
      [-40, 0],
      [0, 25],
      [0, -30],
      [20, 25],
    ] as [number, number][]) {
      const f = frameAim(copies([0, 0], alias), R);
      const covered = f.regions.filter((r) => landsInside(r.region, alias));
      expect([alias, covered.length >= 6]).toEqual([alias, true]);
      expect(covered.every((r) => r.peak === 40 && r.rival === 40 && !r.valid)).toBe(true);
      expect(f.validRegions).toBeLessThanOrEqual(REGIONS - covered.length);
    }
    // 41 across or 31 down is beyond the rival reach: the peak stands alone.
    expect(shiftOf(copies([0, 0], [41, 0]))).toEqual([0, 0]);
    expect(shiftOf(copies([0, 0], [0, 31]))).toEqual([0, 0]);
  });

  test("a region is valid iff its peak is at least 32 and 4 × rival ≤ 3 × peak", () => {
    expect(MIN_PEAK).toBe(32);
    expect(validRegion(32, 0)).toBe(true);
    expect(validRegion(31, 0)).toBe(false);
    expect(validRegion(32, 24)).toBe(true);
    expect(validRegion(32, 25)).toBe(false);
    expect(validRegion(400, 300)).toBe(true);
    expect(validRegion(400, 301)).toBe(false);
  });

  test("the scale step: the most valid regions, then the smallest |σ|, then the smallest σ", () => {
    expect(chooseScale([0, 0, 0, 0, 0, 0, 0])).toBe(0);
    expect(chooseScale([0, 5, 5, 4, 5, 5, 0])).toBe(-100);
    expect(chooseScale([3, 0, 0, 0, 0, 0, 3])).toBe(-300);
    expect(chooseScale([0, 0, 0, 2, 0, 3, 3])).toBe(200);
    expect(chooseScale([1, 2, 3, 4, 5, 6, 7])).toBe(300);
    expect(() => chooseScale([1, 2])).toThrow();
  });

  test("the scale steps zoom the reference about the grid's centre, nearest pixel", () => {
    expect([0, 79, 80, 159].map((x) => zoomed(x, GRID_W, 0))).toEqual([0, 79, 80, 159]);
    expect([0, 79, 80, 159].map((x) => zoomed(x, GRID_W, 100))).toEqual([-8, 79, 80, 167]);
    expect([0, 44, 45, 89].map((y) => zoomed(y, GRID_H, -300))).toEqual([13, 44, 45, 76]);
  });
});

describe("the frame's similarity fit and consensus", () => {
  /** Regions with the given shifts, all valid unless listed in `invalid`. */
  const regions = (shifts: [number, number][], invalid: number[] = []): RegionShift[] =>
    shifts.map(([dx, dy], region) => ({
      region,
      edges: 100,
      dx,
      dy,
      peak: 100,
      rival: 0,
      valid: !invalid.includes(region),
    }));
  const byRegion = (f: (column: number, row: number) => [number, number]) =>
    Array.from({ length: REGIONS }, (_, r) => f(r % 4, Math.floor(r / 4)));

  test("six regions unmoved and six moved by ±8 are unmeasured in both directions, however they are arranged", () => {
    for (const d of [8, -8]) {
      for (const moved of [
        (c: number, r: number) => r * 4 + c >= 6, // by index
        (c: number) => c >= 2, // the right half
        (c: number) => c % 2 === 1, // alternate columns
      ])
        expect([d, fitRegions(regions(byRegion((c, r) => (moved(c, r) ? [d, 0] : [0, 0]))), 0)]).toEqual([
          d,
          { fit: null, consensus: 6 },
        ]);
      // The same in y.
      expect(fitRegions(regions(byRegion((c) => (c >= 2 ? [0, d] : [0, 0]))), 0).fit).toBeNull();
    }
  });

  test("a strict majority of the valid regions decides: 7 of 12 and 6 of 11 measure, 5 of 10 does not", () => {
    const sevenFive = byRegion((c, r) => (r * 4 + c >= 7 ? [8, 0] : [0, 0]));
    const still = { tx: 0, ty: 0, scalePermille: 0, rollPermille: 0 };
    expect(fitRegions(regions(sevenFive), 0)).toEqual({ fit: still, consensus: 7 });
    expect(fitRegions(regions(sevenFive, [0]), 0)).toEqual({ fit: still, consensus: 6 });
    expect(fitRegions(regions(sevenFive, [0, 1]), 0)).toEqual({ fit: null, consensus: 5 });
    // Three wrong regions among nine moved by (2, -1) do not move the model.
    const moved = regions(byRegion((c, r) => ([0, 5, 10].includes(r * 4 + c) ? [11, -12] : [2, -1])));
    expect(fitRegions(moved, 0)).toEqual({ fit: { tx: 2, ty: -1, scalePermille: 0, rollPermille: 0 }, consensus: 9 });
  });

  test("the inlier radius is 1 grid pixel in each component: a region 2 off the model does not count", () => {
    const still = { tx: 0, ty: 0, scalePermille: 0, rollPermille: 0 };
    const oneOff = (d: [number, number]) => regions(byRegion((c, r) => (r * 4 + c === 5 ? d : [0, 0])));
    for (const d of [
      [2, 0],
      [-2, 0],
      [0, 2],
      [0, -2],
      [2, 1],
    ] as [number, number][])
      expect([d, fitRegions(oneOff(d), 0)]).toEqual([d, { fit: still, consensus: 11 }]);
    for (const d of [
      [1, 0],
      [-1, 1],
      [1, -1],
    ] as [number, number][])
      expect([d, fitRegions(oneOff(d), 0).consensus]).toEqual([d, 12]);
  });

  test("the cross terms: a roll's shifts measure as roll, not as shift or zoom", () => {
    // Roll by tan 50 ‰ about the centre, rounded to whole grid pixels: dy = 0.05 X across the columns (X = -60, -20, 20, 60), dx = -0.05 Y down the
    // rows (Y = -30, 0, 30), rounded. The fit of slice 2b discarded exactly these terms and read (0, 0, 0).
    const rolled = regions(byRegion((c, r) => [[2, 0, -2][r]!, [-3, -1, 1, 3][c]!]));
    expect(fitRegions(rolled, 0)).toEqual({ fit: { tx: 0, ty: 0, scalePermille: 0, rollPermille: 54 }, consensus: 12 });
    // And the mirror image: the opposite roll, exactly negated.
    const back = regions(byRegion((c, r) => [-[2, 0, -2][r]!, -[-3, -1, 1, 3][c]!]));
    expect(fitRegions(back, 0).fit!.rollPermille).toBe(-54);
    // A zoom: dx = 0.05 X, dy = 0.0667 Y; measured with the step it was found at.
    const zoomLike = regions(byRegion((c, r) => [2 * c - 3, 2 * r - 2]));
    expect(fitRegions(zoomLike, 0)).toEqual({
      fit: { tx: 0, ty: 0, scalePermille: 54, rollPermille: 0 },
      consensus: 12,
    });
    expect(fitRegions(zoomLike, 100).fit!.scalePermille).toBe(154);
  });

  test("a model whose scale is not positive is unmeasured", () => {
    // Shifts of -0.8 × each region's centre: a scale change of -800 permille on top of the step.
    const collapsing = regions(byRegion((c, r) => [-0.8 * (40 * c - 60), -0.8 * (30 * r - 30)]));
    expect(fitRegions(collapsing, 0)).toEqual({
      fit: { tx: 0, ty: 0, scalePermille: -800, rollPermille: 0 },
      consensus: 12,
    });
    expect(fitRegions(collapsing, -300)).toEqual({ fit: null, consensus: 12 });
  });

  test("measured only from at least 4 valid regions", () => {
    const all = (valid: number[]) => Array.from({ length: REGIONS }, (_, r) => r).filter((r) => !valid.includes(r));
    const still = byRegion(() => [0, 0]);
    expect(fitRegions(regions(still, all([0, 1, 4])), 0)).toEqual({ fit: null, consensus: 0 });
    expect(fitRegions(regions(still, all([0, 1, 4, 5])), 0).consensus).toBe(4);
  });

  test("every output is rounded half away from zero, so a direction is never favoured", () => {
    expect([1, -1, 3, -3, 1, -1, 2, -2].map((n, i) => roundHalfAway(n, i < 4 ? 2 : 3))).toEqual([
      1, -1, 2, -2, 0, 0, 1, -1,
    ]);
    // Half the regions at 0 and half at +1 or -1 (all within 1 of the mean): ±0.5 → ±1, symmetric.
    const half = (d: number) => regions(byRegion((c) => (c % 2 ? [d, 0] : [0, 0])));
    expect(fitRegions(half(1), 0).fit!.tx).toBe(1);
    expect(fitRegions(half(-1), 0).fit!.tx).toBe(-1);
  });
});

describe("the window: all measured frames but one at most, all agreeing", () => {
  const fit = (tx: number, ty = 0, scalePermille = 0, rollPermille = 0): FrameAim => ({
    scale: 0,
    regions: [],
    validRegions: 12,
    validByScale: [],
    consensus: 12,
    fit: { tx, ty, scalePermille, rollPermille },
  });
  const unmeasured: FrameAim = { scale: 0, regions: [], validRegions: 2, validByScale: [], consensus: 0, fit: null };
  const of = (frames: FrameAim[]): AimFit | null => windowAim(frames).fit;

  test("frames [0, 0, 8, 8] and [0, 0, -8, -8] disagree: unmeasured in both directions", () => {
    for (const d of [8, -8]) {
      expect(of([fit(0), fit(0), fit(d), fit(d)])).toBeNull();
      expect(of([fit(0), fit(0), fit(0), fit(d), fit(d)])).toBeNull();
      expect(of([fit(0), fit(0), fit(d), unmeasured, fit(0)])).toBeNull();
      expect(of([fit(0, 0), fit(0, d), fit(0, 0)])).toBeNull();
    }
  });

  test("four aligned and one unmeasured frame measure as aligned (the declared limit); three of five do not", () => {
    const w = windowAim([fit(0), fit(0), unmeasured, fit(0), fit(0)]);
    expect([w.fit, w.measuredFrames, w.agree]).toEqual([{ tx: 0, ty: 0, scalePermille: 0, rollPermille: 0 }, 4, true]);
    const three = windowAim([unmeasured, fit(0), unmeasured, fit(0), fit(0)]);
    expect([three.fit, three.measuredFrames, three.agree]).toEqual([null, 3, true]);
    expect(of([unmeasured, fit(0), unmeasured, fit(0), unmeasured])).toBeNull();
    // All but one, of any count: 3 of 4 and 2 of 3 measure, 2 of 4 does not.
    expect(of([fit(0), unmeasured, fit(0), fit(0)])).toEqual({ tx: 0, ty: 0, scalePermille: 0, rollPermille: 0 });
    expect(of([fit(0), unmeasured, fit(0)])).toEqual({ tx: 0, ty: 0, scalePermille: 0, rollPermille: 0 });
    expect(of([fit(0), unmeasured, fit(0), unmeasured])).toBeNull();
    // And still a strict majority: one frame of two is half of it, and a lone unmeasured frame is nothing.
    expect(of([fit(0), unmeasured])).toBeNull();
    expect(of([unmeasured])).toBeNull();
    expect(of([fit(0)])).toEqual({ tx: 0, ty: 0, scalePermille: 0, rollPermille: 0 });
  });

  test("agreement: tx, ty within 1 grid pixel; scale and roll within 17 permille", () => {
    expect(of([fit(1), fit(0), fit(1)])).toEqual({ tx: 1, ty: 0, scalePermille: 0, rollPermille: 0 });
    expect(of([fit(1), fit(0), fit(-1)])).toBeNull();
    expect(of([fit(0, -1), fit(0, -2), fit(0, -1)])).toEqual({ tx: 0, ty: -2, scalePermille: 0, rollPermille: 0 });
    expect(of([fit(0, 1), fit(0, -1), fit(0, 0)])).toBeNull();
    expect(of([fit(0, 0, 10), fit(0, 0, -7), fit(0, 0, 0)])!.scalePermille).toBe(10);
    expect(of([fit(0, 0, 10), fit(0, 0, -8), fit(0, 0, 0)])).toBeNull();
    expect(of([fit(0, 0, 0, -17), fit(0, 0, 0, 0), fit(0, 0, 0, -3)])!.rollPermille).toBe(-17);
    expect(of([fit(0, 0, 0, -18), fit(0, 0, 0, 0), fit(0, 0, 0, -3)])).toBeNull();
  });

  test("each component is the measured frames' value of largest magnitude, the positive one on a tie", () => {
    // Whichever frame holds it, never the first frame's or a median's value.
    expect(of([fit(0, 1, -8, 3), fit(-1, 0, 8, -4), fit(-1, 1, 0, 0)])).toEqual({
      tx: -1,
      ty: 1,
      scalePermille: 8,
      rollPermille: -4,
    });
    expect(of([fit(0, 0, 0, 0), fit(1, -1, 17, -17), fit(0, 0, 0, 0), fit(0, 0, 0, 0)])).toEqual({
      tx: 1,
      ty: -1,
      scalePermille: 17,
      rollPermille: -17,
    });
  });

  test("the window's map: the most measured frames, then the most consensus over them, then the lowest index", () => {
    const at = (consensus: number): FrameAim => ({ ...fit(0), consensus });
    const none = (consensus: number): FrameAim => ({ ...unmeasured, consensus });
    // Most measured frames, whatever the consensus.
    expect(
      chooseReference([
        [at(12), at(12), none(6), none(6), none(6)],
        [at(7), at(7), at(7), none(6), none(6)],
      ]),
    ).toBe(1);
    // Equal measured frames: the most consensus over the measured frames; an unmeasured frame's consensus counts nothing.
    expect(
      chooseReference([
        [at(9), at(9), at(9), none(6), none(6)],
        [at(9), at(9), at(10), none(0), none(0)],
      ]),
    ).toBe(1);
    expect(
      chooseReference([
        [at(9), at(9), at(10), none(0), none(0)],
        [at(9), at(9), at(9), none(6), none(6)],
      ]),
    ).toBe(0);
    // A full tie: the lowest index.
    expect(chooseReference([[unmeasured], [unmeasured], [unmeasured]])).toBe(0);
    expect(chooseReference([[none(3)], [at(5)], [at(5)]])).toBe(1);
    expect(() => chooseReference([])).toThrow();
  });

  test("aimMatches: measured and within every tolerance, inclusive", () => {
    const w = (tx: number, ty: number, s: number, r: number) =>
      windowAim([fit(tx, ty, s, r), fit(tx, ty, s, r), fit(tx, ty, s, r)]);
    const tol = { maxShift: 2, maxScale: 40, maxRoll: 20 };
    expect(aimMatches(w(2, -2, -40, 20), tol)).toBe(true);
    expect(aimMatches(w(-2, 2, 40, -20), tol)).toBe(true);
    expect(aimMatches(w(3, 0, 0, 0), tol)).toBe(false);
    expect(aimMatches(w(0, -3, 0, 0), tol)).toBe(false);
    expect(aimMatches(w(0, 0, 41, 0), tol)).toBe(false);
    expect(aimMatches(w(0, 0, -41, 0), tol)).toBe(false);
    expect(aimMatches(w(0, 0, 0, 21), tol)).toBe(false);
    expect(aimMatches(w(0, 0, 0, -21), tol)).toBe(false);
    expect(aimMatches(windowAim([unmeasured, unmeasured, unmeasured]), tol)).toBe(false);
  });
});

describe("what a spec may pin", () => {
  test("tolerances: maxShift 0..6 grid pixels, maxScale 0..150 and maxRoll 0..40 permille, whole numbers", () => {
    checkAim([REF], { maxShift: 0, maxScale: 0, maxRoll: 0 });
    checkAim([REF], { maxShift: 6, maxScale: 150, maxRoll: 40 });
    for (const [t, name] of [
      [{ maxShift: -1, maxScale: 0, maxRoll: 0 }, "maxShift"],
      [{ maxShift: 7, maxScale: 0, maxRoll: 0 }, "maxShift"],
      [{ maxShift: 0.5, maxScale: 0, maxRoll: 0 }, "maxShift"],
      [{ maxShift: 0, maxScale: -1, maxRoll: 0 }, "maxScale"],
      [{ maxShift: 0, maxScale: 151, maxRoll: 0 }, "maxScale"],
      [{ maxShift: 0, maxScale: 0, maxRoll: -1 }, "maxRoll"],
      [{ maxShift: 0, maxScale: 0, maxRoll: 41 }, "maxRoll"],
      [{ maxShift: 0, maxScale: 0, maxRoll: 2.5 }, "maxRoll"],
      [{ maxShift: 0, maxScale: 0, maxRoll: Number.NaN }, "maxRoll"],
    ] as const) {
      expect(() => checkAim([REF], t)).toThrow(EngineRefusal);
      expect(() => checkAim([REF], t)).toThrow(new RegExp(`${name} must be 0\\.\\.`));
    }
  });

  test("a reference needs 4 regions of at least 32 edges", () => {
    const withEdges = (counts: number[]) => {
      const m = new Uint8Array(GRID_W * GRID_H);
      counts.forEach((n, region) => {
        const [x0, y0] = [(region % 4) * 40 + 1, Math.floor(region / 4) * 30 + 1];
        for (let k = 0; k < n; k++) m[(y0 + Math.floor(k / 30)) * GRID_W + x0 + (k % 30)] = 1;
      });
      return m;
    };
    const tol = { maxShift: 2, maxScale: 50, maxRoll: 10 };
    checkAim([withEdges([32, 32, 32, 32])], tol);
    expect(() => checkAim([withEdges([32, 32, 32, 31, 31])], tol)).toThrow(
      /map 0 has 3 regions of at least 32 edges, edge_alignment_v1 needs 4/,
    );
    expect(() => checkAim([], tol)).toThrow(ViewBlobError);
  });

  test("a reference map holds at most twice the edge budget, 3476 edges", () => {
    // The first n interior pixels in row order: every region of the top row is full long before n = 3476.
    const first = (n: number) => {
      const m = new Uint8Array(GRID_W * GRID_H);
      for (let k = 0; k < n; k++) m[(1 + Math.floor(k / (GRID_W - 2))) * GRID_W + 1 + (k % (GRID_W - 2))] = 1;
      return m;
    };
    const tol = { maxShift: 2, maxScale: 50, maxRoll: 10 };
    expect(2 * EDGE_BUDGET).toBe(3476);
    checkAim([first(3476)], tol);
    checkAim([REF, first(3476)], tol);
    for (const reference of [[first(3477)], [REF, first(3477)]]) {
      expect(() => checkAim(reference, tol)).toThrow(ViewBlobError);
      expect(() => checkAim(reference, tol)).toThrow(
        new RegExp(`map ${reference.length - 1} has 3477 edges, edge_alignment_v1 allows at most 3476`),
      );
    }
  });
});

describe("blob", () => {
  const SECOND = buildAppearance([edgeMap(scene(11), W, H)], ALL);

  test("round trips K = 1, 2 and 3 maps in order, through the blob store too", async () => {
    for (const reference of [[REF], [REF, SECOND], [SECOND, REF]]) {
      const bytes = encodeAimReference(reference);
      expect(bytes.length).toBe(AIM_REFERENCE_TAG.length + 4 + reference.length * GRID_W * GRID_H);
      expect(decodeAimReference(bytes)).toEqual(reference);
    }
    const three = [REF, SECOND, buildAppearance([edgeMap(scene(99), W, H)], ALL)];
    expect(decodeAimReference(encodeAimReference(three))).toEqual(three);
    const bytes = encodeAimReference([REF, SECOND]);
    const dir = await mkdtemp(join(tmpdir(), "parallax-aim-"));
    const pin = await storeBlob(dir, bytes);
    expect(pin).toBe(sha(bytes));
    expect(decodeAimReference(await loadBlob(dir, pin))).toEqual([REF, SECOND]);
  });

  test("malformed blobs, and those of formats v1 and v2, are refused as configuration errors (exit 78)", () => {
    const b = encodeAimReference([REF, SECOND]);
    const head = AIM_REFERENCE_TAG.length;
    const edit = (at: number, v: number) => Uint8Array.from(b, (x, i) => (i === at ? v : x));
    const pixel = (map: number, x: number, y: number) => head + 4 + map * GRID_W * GRID_H + y * GRID_W + x;
    const v1Reference = encodeReference(normalize(new Array(CELLS * 8).fill(1)));
    const formatV2 = Uint8Array.from([
      ...ascii("parallax/view/edge_alignment_v1/reference/v2\n"),
      ...[GRID_W, GRID_H, 8],
      ...REF,
    ]);
    const twice = Uint8Array.from([...b.subarray(0, head + 3), 2, ...REF, ...REF]);
    const bad: [() => unknown, RegExp][] = [
      [() => decodeAimReference(edit(0, 0x50)), /wrong tag/],
      [() => decodeAimReference(v1Reference), /wrong tag/],
      [() => decodeAimReference(formatV2), /wrong tag/],
      [() => decodeAimReference(b.subarray(0, head - 1)), /wrong tag/],
      [() => decodeAimReference(edit(head, 159)), /159x90 pixels/],
      [() => decodeAimReference(edit(head + 1, 91)), /160x91 pixels/],
      [() => decodeAimReference(edit(head + 2, 9)), /9 bins/],
      [() => decodeAimReference(b.subarray(0, head + 2)), /undefined bins/],
      [() => decodeAimReference(b.subarray(0, head + 3)), /appearance maps, not undefined/],
      [() => decodeAimReference(edit(head + 3, 0)), /1\.\.3 appearance maps, not 0/],
      [() => decodeAimReference(edit(head + 3, 4)), /1\.\.3 appearance maps, not 4/],
      [() => decodeAimReference(edit(head + 3, 1)), /bytes/],
      [() => decodeAimReference(edit(head + 3, 3)), /bytes/],
      [() => decodeAimReference(b.subarray(0, b.length - 1)), /bytes/],
      [() => decodeAimReference(Uint8Array.from([...b, 0])), /bytes/],
      [() => decodeAimReference(edit(pixel(0, 5, 5), 9)), /map 0 pixel \d+ is 9, not 0\.\.8/],
      [() => decodeAimReference(edit(pixel(1, 5, 5), 9)), /map 1 pixel \d+ is 9, not 0\.\.8/],
      [() => decodeAimReference(edit(pixel(0, 0, 40), 1)), /border/],
      [() => decodeAimReference(edit(pixel(1, 159, 40), 1)), /border/],
      [() => decodeAimReference(edit(pixel(0, 40, 0), 1)), /border/],
      [() => decodeAimReference(edit(pixel(1, 40, 89), 1)), /border/],
      [() => decodeAimReference(twice), /maps 0 and 1 are identical/],
    ];
    for (const [f, why] of bad) {
      expect(f).toThrow(ViewBlobError);
      expect(f).toThrow(EngineRefusal);
      expect(f).toThrow(why);
    }
    // The encoder writes only what the decoder accepts.
    const border = Uint8Array.from(REF);
    border[0] = 1;
    expect(() => encodeAimReference([SECOND, border])).toThrow(/map 1 pixel 0 is on the grid's border/);
    expect(() => encodeAimReference([new Uint8Array(10)])).toThrow(/10 pixels/);
    expect(() => encodeAimReference([])).toThrow(/not 0/);
    expect(() => encodeAimReference([REF, SECOND, REF])).toThrow(/maps 0 and 2 are identical/);
    expect(() => encodeAimReference([REF, SECOND, REF, SECOND])).toThrow(/not 4/);
  });
});
