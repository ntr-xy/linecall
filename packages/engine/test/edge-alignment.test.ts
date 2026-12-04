// edge_alignment_v1 on synthetic pictures and constructed edge maps: the edge map, the reference rule and its mask,
// measured shifts (exact, to the search boundary) and zooms, featureless and masked pictures, the region rules
// (tie-break, validity, rival distance), the frame fit and window medians, determinism, and the blob with every
// refusal. No decoding here.

import { describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  aim,
  AIM_REFERENCE_TAG,
  aimMatches,
  buildAimReference,
  checkAim,
  decodeAimReference,
  edgeMap,
  encodeAimReference,
  fitRegions,
  frameAim,
  MIN_PEAK,
  regionEdges,
  REGIONS,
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
const P = scene(7);
const REF = buildAimReference([edgeMap(P, W, H)], ALL);
const shifted = (dx: number, dy: number, p = P) => translate({ luma: p, width: W, height: H }, dx, dy);
const measure = (picture: Uint8Array, reference = REF) => frameAim(edgeMap(picture, W, H), reference);

describe("edge maps and the reference", () => {
  test("an edge map holds 1 + bin at sobel_orientation_v1's edge pixels", () => {
    // A vertical step between grid columns 79 and 80: bin 0 on both, interior rows only.
    const m = edgeMap(
      Uint8Array.from({ length: W * H }, (_, i) => (i % W < 640 ? 16 : 235)),
      W,
      H,
    );
    const at = [...m.keys()].filter((p) => m[p] !== 0);
    expect(at.length).toBe(2 * (GRID_H - 2));
    expect(
      at.every((p) => m[p] === 1 && [79, 80].includes(p % GRID_W) && p >= GRID_W && p < GRID_W * (GRID_H - 1)),
    ).toBe(true);
    expect(edgeMap(uniform(W, H, 0), W, H).every((v) => v === 0)).toBe(true);
  });

  test("a reference edge is an edge in a strict majority of the frames, in its commonest bin, lowest on a tie", () => {
    const map = (values: Record<number, number>) => {
      const m = new Uint8Array(GRID_W * GRID_H);
      for (const [p, v] of Object.entries(values)) m[Number(p)] = v;
      return m;
    };
    const p = 5 * GRID_W + 5;
    const ref = (...frames: EdgeMap[]) => buildAimReference(frames, ALL)[p];
    expect(ref(map({ [p]: 3 }), map({ [p]: 3 }), map({}))).toBe(3); // 2 of 3
    expect(ref(map({ [p]: 3 }), map({}))).toBe(0); // 1 of 2 is no majority
    expect(ref(map({ [p]: 3 }), map({ [p]: 5 }), map({ [p]: 5 }))).toBe(5); // commonest bin
    expect(ref(map({ [p]: 6 }), map({ [p]: 2 }), map({ [p]: 4 }))).toBe(2); // a three-way tie: lowest
    expect(ref(map({ [p]: 6 }), map({ [p]: 2 }), map({ [p]: 6 }), map({ [p]: 2 }))).toBe(2);
    // Pixel (5, 5) is in cell 0: masked out, it is never a reference edge.
    const off = ALL.map((_, c) => c !== 0);
    expect(buildAimReference([map({ [p]: 3 })], off)[p]).toBe(0);
    expect(() => buildAimReference([], ALL)).toThrow();
    expect(() => buildAimReference([map({})], ALL.slice(1))).toThrow();
    expect(() => buildAimReference([new Uint8Array(10)], ALL)).toThrow();
  });
});

describe("measured on synthetic scenes", () => {
  test("the same picture: (0, 0, 0), every region valid", () => {
    const f = measure(P);
    expect(f.fit).toEqual({ tx: 0, ty: 0, scalePermille: 0 });
    expect([f.scale, f.validRegions]).toEqual([0, REGIONS]);
  });

  test("a shift by whole grid pixels is recovered exactly, to the search boundary", () => {
    // 8 px at 720p is one grid pixel; the content moves by (dx, dy).
    for (const [dx, dy] of [
      [8, 0],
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
      expect(measure(shifted(dx, dy)).fit).toEqual({ tx: dx / 8, ty: dy / 8, scalePermille: 0 });
  });

  test("zooms measure their scale change: 1.1× about +100, 1.25× about +250 permille", () => {
    const z11 = measure(zoom({ luma: P, width: W, height: H }, 11, 10)).fit!;
    const z125 = measure(zoom({ luma: P, width: W, height: H }, 5, 4)).fit!;
    expect(Math.abs(z11.scalePermille - 100)).toBeLessThanOrEqual(10);
    expect(Math.abs(z125.scalePermille - 250)).toBeLessThanOrEqual(25);
    for (const f of [z11, z125]) expect([Math.abs(f.tx) <= 1, Math.abs(f.ty) <= 1]).toEqual([true, true]);
  });

  test("black, flat, noise, block textures and another scene are not enough evidence, and do not match", () => {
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
      expect(aimMatches(w, { maxShift: 6, maxScale: 150 })).toBe(false);
    }
  });

  test("a mostly-masked reference cannot measure, and the spec may not pin it", () => {
    // Only the cells of regions 0, 1 and 2 (cell rows 0..2, columns 0..11) are in the mask.
    const mask = ALL.map((_, c) => Math.floor(c / CELLS_X) < 3 && c % CELLS_X < 12);
    const ref = buildAimReference([edgeMap(P, W, H)], mask);
    expect(regionEdges(ref).map((n) => n > 0)).toEqual([...[true, true, true], ...new Array(9).fill(false)]);
    const f = measure(P, ref);
    expect([f.validRegions, f.fit]).toEqual([3, null]);
    expect(() => checkAim(ref, { maxShift: 2, maxScale: 50 })).toThrow(ViewBlobError);
    expect(() => checkAim(ref, { maxShift: 2, maxScale: 50 })).toThrow(/3 regions of at least 32 edges/);
  });

  test("a masked-out overlay does not vote: it stays put while the scene moves", () => {
    // An opaque overlay over regions 0..5 (the top row and the first two of the middle row) that does not move when
    // the scene does. Unmasked, its six regions say (0, 0) and outvote the six that see the scene move 8 grid pixels.
    const overlay = scene(99);
    const inOverlay = (x: number, y: number) => y < 240 || (y < 480 && x < 640);
    const withOverlay = (p: Uint8Array) => p.map((v, i) => (inOverlay(i % W, Math.floor(i / W)) ? overlay[i]! : v));
    const reference = edgeMap(withOverlay(P), W, H);
    const frame = withOverlay(shifted(64, 0));
    const mask = ALL.map((_, c) => !inOverlay((c % CELLS_X) * 80, Math.floor(c / CELLS_X) * 80));
    expect(measure(frame, buildAimReference([reference], ALL)).fit!.tx).toBe(0);
    const masked = measure(frame, buildAimReference([reference], mask));
    expect(masked.regions.slice(0, 6).map((r) => r.edges)).toEqual([0, 0, 0, 0, 0, 0]);
    expect(masked.fit).toEqual({ tx: 8, ty: 0, scalePermille: 0 });
  });

  test("a window: the pictures' aim from a strict majority of measured frames", () => {
    const black = uniform(W, H, 0);
    const moved = shifted(64, 0);
    const three = aim([black, moved, moved, black, moved], W, H, REF);
    expect(three).toEqual({
      fit: { tx: 8, ty: 0, scalePermille: 0 },
      measuredFrames: 3,
      validRegions: [0, 12, 12, 0, 12],
    });
    expect(aimMatches(three, { maxShift: 6, maxScale: 150 })).toBe(false);
    expect(aimMatches(aim([P, P, P, P, P], W, H, REF), { maxShift: 0, maxScale: 0 })).toBe(true);
    const two = aim([black, moved, black, black, P], W, H, REF);
    expect([two.fit, two.measuredFrames]).toEqual([null, 2]);
    expect(aimMatches(two, { maxShift: 6, maxScale: 150 })).toBe(false);
  });

  test("deterministic, and pinned", () => {
    const vector = [
      measure(shifted(64, -64)),
      measure(zoom({ luma: P, width: W, height: H }, 11, 10)),
      measure(zoom({ luma: P, width: W, height: H }, 5, 4)),
      measure(scene(99)),
    ];
    expect(JSON.stringify(vector)).toBe(JSON.stringify([measure(shifted(64, -64)), ...vector.slice(1)]));
    expect(sha(encodeAimReference(REF))).toBe("a12e8cfbf1801ea9f04f9ac34bd7c9c50dfae6d6984773b9ac068ff510474fa2");
    expect(sha(new TextEncoder().encode(JSON.stringify(vector)))).toBe(
      "0318debed400bd0d643dd25259e22597796807413f419174730cfe93dba615e4",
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
  /** A frame with R's edges at each of the offsets. */
  const copies = (...offsets: [number, number][]) => {
    const m = new Uint8Array(GRID_W * GRID_H);
    for (let p = 0; p < m.length; p++) if (R[p]) for (const [dx, dy] of offsets) m[p + dy * GRID_W + dx] = 1;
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

  test("a region is valid iff its peak is at least 32 and 4 × rival ≤ 3 × peak", () => {
    expect(MIN_PEAK).toBe(32);
    expect(validRegion(32, 0)).toBe(true);
    expect(validRegion(31, 0)).toBe(false);
    expect(validRegion(32, 24)).toBe(true);
    expect(validRegion(32, 25)).toBe(false);
    expect(validRegion(400, 300)).toBe(true);
    expect(validRegion(400, 301)).toBe(false);
  });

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

  test("a frame is measured from at least 4 valid regions: lower medians of the shifts, pairs in a row or column", () => {
    // dx by column -3, -1, 1, 3; dy by row -2, 0, 2: a zoom of 2 / 40 across and 2 / 30 down.
    const zoomLike = Array.from({ length: REGIONS }, (_, r): [number, number] => [
      2 * (r % 4) - 3,
      2 * Math.floor(r / 4) - 2,
    ]);
    // 18 row pairs give 50, 12 column pairs 67: the lower median of the 30 is 50. dx: the 6th smallest of 12 is -1.
    expect(fitRegions(regions(zoomLike), 0)).toEqual({ tx: -1, ty: 0, scalePermille: 50 });
    expect(fitRegions(regions(zoomLike), 100)!.scalePermille).toBe(150);
    // Three wrong regions (one per row) among nine moved by (2, -1) move no median: of the 30 pairs, the 15 good ones
    // give 0, and the bad ones fall 9 below and 6 above.
    const moved = Array.from({ length: REGIONS }, (_, r): [number, number] =>
      [0, 5, 10].includes(r) ? [11, -12] : [2, -1],
    );
    expect(fitRegions(regions(moved), 0)).toEqual({ tx: 2, ty: -1, scalePermille: 0 });
    const only = (valid: number[]) => Array.from({ length: REGIONS }, (_, r) => r).filter((r) => !valid.includes(r));
    expect(fitRegions(regions(zoomLike, only([0, 1, 4])), 0)).toBeNull();
    expect(fitRegions(regions(zoomLike, only([0, 1, 4, 5])), 0)).not.toBeNull();
  });

  test("each pair's slope is rounded half up", () => {
    // Regions 0, 2, 8, 10 (rows 0 and 2, columns 0 and 2): row pairs over 80, column pairs over 60.
    const invalid = [1, 3, 4, 5, 6, 7, 9, 11];
    const at = (dx2: number) => {
      const s: [number, number][] = new Array(REGIONS).fill([0, 0]);
      s[2] = [dx2, 0];
      s[10] = [dx2, 1];
      s[8] = [0, 1];
      return fitRegions(regions(s, invalid), 0)!.scalePermille;
    };
    // Row pairs 1000 × ±1 / 80 = ±12.5, column pairs 1000 / 60 = 16.7 → 17; the lower median of four is the second.
    expect(at(1)).toBe(13);
    expect(at(-1)).toBe(-12);
  });

  const fit = (tx: number, ty: number, scalePermille: number): FrameAim => ({
    scale: 0,
    regions: [],
    validRegions: 12,
    validByScale: [],
    fit: { tx, ty, scalePermille },
  });
  const unmeasured: FrameAim = { scale: 0, regions: [], validRegions: 2, validByScale: [], fit: null };
  const of = (frames: FrameAim[]): AimFit | null => windowAim(frames).fit;

  test("a window's aim is the lower median of its measured frames, each component on its own", () => {
    expect(of([fit(5, 0, 9), fit(-3, 1, 0), fit(0, 2, 7), fit(9, 3, 3), fit(1, 4, 1)])).toEqual({
      tx: 1,
      ty: 2,
      scalePermille: 3,
    });
    expect(of([fit(5, 0, 9), unmeasured, fit(-3, 1, 0), fit(0, 2, 7), fit(9, 3, 3)])).toEqual({
      tx: 0,
      ty: 1,
      scalePermille: 3,
    });
    expect(of([unmeasured, fit(5, 0, 9), unmeasured, fit(-3, 1, 0), fit(0, 2, 7)])).toEqual({
      tx: 0,
      ty: 1,
      scalePermille: 7,
    });
    expect(of([unmeasured, fit(5, 0, 9), unmeasured, fit(-3, 1, 0), unmeasured])).toBeNull();
    // A strict majority: half of an even count is not enough.
    expect(of([fit(5, 0, 9), unmeasured, fit(-3, 1, 0), unmeasured])).toBeNull();
  });

  test("aimMatches: measured and within both tolerances, inclusive", () => {
    const w = (tx: number, ty: number, s: number) => windowAim([fit(tx, ty, s), fit(tx, ty, s), fit(tx, ty, s)]);
    const tol = { maxShift: 2, maxScale: 40 };
    expect(aimMatches(w(2, -2, -40), tol)).toBe(true);
    expect(aimMatches(w(3, 0, 0), tol)).toBe(false);
    expect(aimMatches(w(0, -3, 0), tol)).toBe(false);
    expect(aimMatches(w(0, 0, 41), tol)).toBe(false);
    expect(aimMatches(w(0, 0, -41), tol)).toBe(false);
  });

  test("the scale steps zoom the reference about the grid's centre, nearest pixel", () => {
    expect([0, 79, 80, 159].map((x) => zoomed(x, GRID_W, 0))).toEqual([0, 79, 80, 159]);
    expect([0, 79, 80, 159].map((x) => zoomed(x, GRID_W, 100))).toEqual([-8, 79, 80, 167]);
    expect([0, 44, 45, 89].map((y) => zoomed(y, GRID_H, -300))).toEqual([13, 44, 45, 76]);
  });
});

describe("what a spec may pin", () => {
  test("tolerances: maxShift 0..6 grid pixels, maxScale 0..150 permille", () => {
    checkAim(REF, { maxShift: 0, maxScale: 0 });
    checkAim(REF, { maxShift: 6, maxScale: 150 });
    for (const t of [
      { maxShift: -1, maxScale: 0 },
      { maxShift: 7, maxScale: 0 },
      { maxShift: 0.5, maxScale: 0 },
      { maxShift: 0, maxScale: -1 },
      { maxShift: 0, maxScale: 151 },
    ]) {
      expect(() => checkAim(REF, t)).toThrow(EngineRefusal);
      expect(() => checkAim(REF, t)).toThrow(/must be 0\.\./);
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
    checkAim(withEdges([32, 32, 32, 32]), { maxShift: 2, maxScale: 50 });
    expect(() => checkAim(withEdges([32, 32, 32, 31, 31]), { maxShift: 2, maxScale: 50 })).toThrow(
      /3 regions of at least 32 edges, edge_alignment_v1 needs 4/,
    );
  });
});

describe("blob", () => {
  test("round trips, through the blob store too", async () => {
    const bytes = encodeAimReference(REF);
    expect(bytes.length).toBe(AIM_REFERENCE_TAG.length + 3 + GRID_W * GRID_H);
    expect(decodeAimReference(bytes)).toEqual(REF);
    const dir = await mkdtemp(join(tmpdir(), "parallax-aim-"));
    const pin = await storeBlob(dir, bytes);
    expect(pin).toBe(sha(bytes));
    expect(decodeAimReference(await loadBlob(dir, pin))).toEqual(REF);
  });

  test("malformed blobs are refused as configuration errors (exit 78)", () => {
    const b = encodeAimReference(REF);
    const head = AIM_REFERENCE_TAG.length;
    const edit = (at: number, v: number) => Uint8Array.from(b, (x, i) => (i === at ? v : x));
    const pixel = (x: number, y: number) => head + 3 + y * GRID_W + x;
    const v1Reference = encodeReference(normalize(new Array(CELLS * 8).fill(1)));
    const bad: [() => unknown, RegExp][] = [
      [() => decodeAimReference(edit(0, 0x50)), /wrong tag/],
      [() => decodeAimReference(v1Reference), /wrong tag/],
      [() => decodeAimReference(b.subarray(0, head - 1)), /wrong tag/],
      [() => decodeAimReference(edit(head, 159)), /159x90 pixels/],
      [() => decodeAimReference(edit(head + 1, 91)), /160x91 pixels/],
      [() => decodeAimReference(edit(head + 2, 9)), /9 bins/],
      [() => decodeAimReference(b.subarray(0, head + 2)), /undefined bins/],
      [() => decodeAimReference(b.subarray(0, b.length - 1)), /bytes/],
      [() => decodeAimReference(Uint8Array.from([...b, 0])), /bytes/],
      [() => decodeAimReference(edit(pixel(5, 5), 9)), /is 9, not 0\.\.8/],
      [() => decodeAimReference(edit(pixel(0, 40), 1)), /border/],
      [() => decodeAimReference(edit(pixel(159, 40), 1)), /border/],
      [() => decodeAimReference(edit(pixel(40, 0), 1)), /border/],
      [() => decodeAimReference(edit(pixel(40, 89), 1)), /border/],
    ];
    for (const [f, why] of bad) {
      expect(f).toThrow(ViewBlobError);
      expect(f).toThrow(EngineRefusal);
      expect(f).toThrow(why);
    }
    // The encoder writes only what the decoder accepts.
    const border = Uint8Array.from(REF);
    border[0] = 1;
    expect(() => encodeAimReference(border)).toThrow(/border/);
    expect(() => encodeAimReference(new Uint8Array(10))).toThrow(/10 pixels/);
  });
});
