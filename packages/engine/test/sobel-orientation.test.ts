// sobel_orientation_v1 on synthetic pictures: bins, the magnitude floor, normalization, masking, scoring,
// aggregation, the reference rule, and the blob formats with every refusal. No decoding or files here (view.test.ts).

import { describe, expect, test } from "bun:test";
import {
  BINS,
  buildReference,
  CELLS,
  CELLS_X,
  checkView,
  decodeMask,
  decodeReference,
  downscale,
  encodeMask,
  encodeReference,
  features,
  forEachEdge,
  frameScore,
  MAGNITUDE_FLOOR,
  MASK_TAG,
  median,
  MIN_MASK_CELLS,
  normalize,
  orientationBin,
  Q,
  REFERENCE_TAG,
  sampledSegments,
  ViewBlobError,
} from "../src/sobel-orientation";
import { EngineRefusal } from "../src/errors";

const W = 1280;
const H = 720;
const picture = (f: (x: number, y: number) => number) => {
  const p = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) p[y * W + x] = f(x, y);
  return p;
};
const sha = (b: Uint8Array) => new Bun.CryptoHasher("sha256").update(b).digest("hex");
const cell = (h: Uint16Array, c: number) => Array.from(h.subarray(c * BINS, (c + 1) * BINS));
const edged = (h: Uint16Array) => Array.from({ length: CELLS }, (_, c) => cell(h, c).some((v) => v > 0));
/** A deterministic pseudo-random luma in [lo, hi] (LCG). */
const noise = (seed: number, lo: number, hi: number) => {
  let s = seed;
  return picture(() => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return lo + (s % (hi - lo + 1));
  });
};

describe("orientation bins", () => {
  test("each bin is 22.5° wide, centred on k × 22.5°, sign-agnostic", () => {
    for (let k = 0; k < 8; k++)
      for (const offset of [-11, 0, 11]) {
        const a = ((k * 22.5 + offset) * Math.PI) / 180;
        const [gx, gy] = [Math.round(1000 * Math.cos(a)), Math.round(1000 * Math.sin(a))];
        expect(orientationBin(gx, gy)).toBe(k);
        expect(orientationBin(-gx, -gy)).toBe(k);
      }
  });
  test("the boundaries are at 11.25° + k × 22.5°", () => {
    const at = (deg: number) => {
      const a = (deg * Math.PI) / 180;
      return orientationBin(Math.round(1e5 * Math.cos(a)), Math.round(1e5 * Math.sin(a)));
    };
    expect([11.2, 11.3, 33.7, 33.8, 56.2, 56.3, 78.7, 78.8].map(at)).toEqual([0, 1, 1, 2, 2, 3, 3, 4]);
    expect([101.2, 101.3, 168.7, 168.8].map(at)).toEqual([4, 5, 7, 0]);
  });
  test("the tangent constants, each at an integer gradient its neighbours would bin differently", () => {
    // Every |gx|, |gy| ≤ 1020 on an 8-bit grid; at each of these, T - 1 or T + 1 in place of T changes the bin.
    const witnesses = [
      [161, 32],
      [196, 39],
      [217, 145],
      [187, 125],
      [137, 205],
      [147, 220],
      [110, 553],
      [73, 367],
    ];
    expect(witnesses.map(([a, g]) => orientationBin(a!, g!))).toEqual([0, 1, 1, 2, 2, 3, 3, 4]);
    expect(witnesses.map(([a, g]) => orientationBin(-a!, g!))).toEqual([0, 7, 7, 6, 6, 5, 5, 4]);
  });
  test("axis-aligned gradients", () => {
    expect([orientationBin(5, 0), orientationBin(-5, 0), orientationBin(0, 5), orientationBin(0, -5)]).toEqual([
      0, 0, 4, 4,
    ]);
  });
});

describe("features", () => {
  // Grid pixels are 8×8 boxes; a step between grid columns 79 and 80 (x = 640) lands on grid pixels 79 and 80, in
  // cell column 7 (x 70..79) and 8 (x 80..89).
  const step = (lo: number, hi: number) => picture((x) => (x < 640 ? lo : hi));

  test("only the grid's interior has gradients: steps next to each border vote from the first interior pixel", () => {
    // A step between grid pixels 0 and 1 (or 158 and 159, rows 0 and 1, 88 and 89) is seen by interior pixel 1 (158,
    // 1, 88) alone: the border pixels have no gradient, and nothing reads outside the grid.
    const cells = (p: Uint8Array) => edged(features(p, W, H)).flatMap((on, c) => (on ? [c] : []));
    const column = (col: number) => Array.from({ length: 9 }, (_, row) => row * CELLS_X + col);
    const row = (r: number) => Array.from({ length: CELLS_X }, (_, col) => r * CELLS_X + col);
    expect(cells(picture((x) => (x < 8 ? 16 : 235)))).toEqual(column(0));
    expect(cells(picture((x) => (x < W - 8 ? 16 : 235)))).toEqual(column(15));
    expect(cells(picture((_, y) => (y < 8 ? 16 : 235)))).toEqual(row(0));
    expect(cells(picture((_, y) => (y < H - 8 ? 16 : 235)))).toEqual(row(8));
  });
  test("a vertical step votes bin 0 in the cells along it only", () => {
    const f = features(step(16, 235), W, H);
    for (let c = 0; c < CELLS; c++) {
      const col = c % CELLS_X;
      expect(cell(f, c)).toEqual(col === 7 || col === 8 ? [Q, 0, 0, 0, 0, 0, 0, 0] : [0, 0, 0, 0, 0, 0, 0, 0]);
    }
  });
  test("horizontal and diagonal steps vote bins 4, 2 and 6", () => {
    const dominant = (p: Uint8Array) => {
      const f = features(p, W, H);
      const votes = new Set<number>();
      for (let c = 0; c < CELLS; c++) cell(f, c).forEach((v, b) => v > 0 && votes.add(b));
      return [...votes];
    };
    expect(dominant(picture((_, y) => (y < 360 ? 16 : 235)))).toEqual([4]);
    // Brighter toward +x+y (down-right): 45°. Brighter toward +x−y (up-right): 135°.
    expect(dominant(picture((x, y) => (x + y < 1000 ? 16 : 235)))).toEqual([2]);
    expect(dominant(picture((x, y) => (x - y < 280 ? 16 : 235)))).toEqual([6]);
  });
  test("the magnitude floor: m = 30 does not vote, m = 32 does (m is always even)", () => {
    // A step of Δ grid levels gives m = 4Δ; one grid pixel Δ above its neighbours gives its 8 neighbours m = 2Δ.
    expect(edged(features(step(100, 107), W, H)).some(Boolean)).toBe(false);
    expect(edged(features(step(100, 108), W, H)).filter(Boolean).length).toBe(18);
    const dot = (d: number) => picture((x, y) => (x >> 3 === 45 && y >> 3 === 45 ? 100 + d : 100));
    expect(features(dot(15), W, H).every((v) => v === 0)).toBe(true);
    // Grid pixel (45, 45) and its neighbours are all in cell (4, 4): x and y 40..49.
    expect(edged(features(dot(16), W, H)).flatMap((on, c) => (on ? [c] : []))).toEqual([4 * 16 + 4]);
  });
  test("forEachEdge's floor is a parameter whose default is MAGNITUDE_FLOOR", () => {
    // A step of 4 grid levels: m = 16 on grid columns 79 and 80 of each interior row.
    const grid = downscale(step(100, 104), W, H);
    const visited = (floor?: number) => {
      const out: number[] = [];
      forEachEdge(grid, (x, y, _bin, m) => out.push(x, y, m), floor);
      return out.length / 3;
    };
    expect(MAGNITUDE_FLOOR).toBe(32);
    expect([visited(), visited(MAGNITUDE_FLOOR), visited(18), visited(16), visited(0)]).toEqual([0, 0, 0, 176, 13904]);
    expect(() => forEachEdge(grid, () => {}, -1)).toThrow(/whole number/);
    expect(() => forEachEdge(grid, () => {}, 1.5)).toThrow(/whole number/);
  });
  test("flat, black and low-amplitude noise frames have no edges", () => {
    for (const p of [picture(() => 0), picture(() => 128), noise(1, 100, 110)])
      expect(features(p, W, H).every((v) => v === 0)).toBe(true);
  });
  test("deterministic, and pinned", () => {
    const p = picture((x, y) => (((x >> 5) ^ (y >> 4)) & 1 ? 40 : 200) + ((x * y) % 7));
    const once = features(p, W, H);
    // Pinned as its encoding (big-endian, encodeReference), not this machine's byte order.
    expect(encodeReference(features(p, W, H))).toEqual(encodeReference(once));
    expect(sha(encodeReference(once))).toBe("cd13210e72149c2b191095405719381f11a053826df2ad9a54a3b51198c02163");
  });
  test("the grid: box means rounded half up; only 160b × 90b pictures", () => {
    // One 8×8 box summing to 32 (half of 64) rounds up to 1; 31 rounds down to 0.
    const ones = (n: number) => picture((x, y) => (x < 8 && y < 8 && y * 8 + x < n ? 1 : 0));
    expect(downscale(ones(32), W, H)[0]).toBe(1);
    expect(downscale(ones(31), W, H)[0]).toBe(0);
    expect(downscale(new Uint8Array(640 * 360).fill(9), 640, 360).length).toBe(160 * 90);
    expect(() => downscale(new Uint8Array(854 * 480), 854, 480)).toThrow(/not 160b x 90b/);
    expect(() => downscale(new Uint8Array(1280 * 720), 1280, 721)).toThrow(/not 160b x 90b/);
  });
});

describe("normalization, scoring, aggregation", () => {
  const hist = (cells: Record<number, number[]>) => {
    const h = new Uint16Array(CELLS * BINS);
    for (const [c, v] of Object.entries(cells)) h.set(v, Number(c) * BINS);
    return h;
  };
  const only = (...cells: number[]) => Array.from({ length: CELLS }, (_, c) => cells.includes(c));

  test("a cell sums to exactly Q, leftovers to the largest remainders, lower bin first", () => {
    expect(cell(normalize([1, 1, 1, 0, 0, 0, 0, 0]), 0)).toEqual([1366, 1365, 1365, 0, 0, 0, 0, 0]);
    expect(cell(normalize([0, 3, 0, 0, 0, 0, 0, 1]), 0)).toEqual([0, 3072, 0, 0, 0, 0, 0, 1024]);
    expect(cell(normalize([0, 0, 0, 0, 0, 0, 0, 0]), 0)).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
  });
  test("histogram intersection over the mask, milli", () => {
    const ref = hist({ 0: [Q / 2, Q / 2, 0, 0, 0, 0, 0, 0], 1: [Q, 0, 0, 0, 0, 0, 0, 0] });
    expect(frameScore(ref, ref, only(0, 1))).toBe(1000);
    expect(frameScore(hist({ 0: [Q, 0, 0, 0, 0, 0, 0, 0] }), ref, only(0))).toBe(500);
    // Cell 1 has no edges in the frame: it scores 0.
    expect(frameScore(hist({ 0: [Q / 2, Q / 2, 0, 0, 0, 0, 0, 0] }), ref, only(0, 1))).toBe(500);
    // Unmasked cells do not count, however different.
    expect(frameScore(hist({ 0: [Q / 2, Q / 2, 0, 0, 0, 0, 0, 0], 5: [0, Q, 0, 0, 0, 0, 0, 0] }), ref, only(0))).toBe(
      1000,
    );
    expect(frameScore(new Uint16Array(CELLS * BINS), ref, only(0, 1))).toBe(0);
    // Rounds down: 1/3 of the mass in common.
    expect(
      frameScore(hist({ 0: [1366, 1365, 1365, 0, 0, 0, 0, 0] }), hist({ 0: [1366, 0, 0, 0, 0, 0, 0, 2730] }), only(0)),
    ).toBe(333);
  });
  test("five segments evenly spaced over the window; the median of five", () => {
    expect(sampledSegments(14)).toEqual([1, 4, 7, 9, 12]);
    expect(sampledSegments(36)).toEqual([3, 10, 18, 25, 32]);
    expect(sampledSegments(3)).toEqual([0, 0, 1, 2, 2]);
    expect(sampledSegments(1)).toEqual([0, 0, 0, 0, 0]);
    expect(() => sampledSegments(0)).toThrow();
    expect(median([900, 0, 880, 0, 910])).toBe(880);
    expect(median([0, 0, 1000, 1000, 1000])).toBe(1000);
    expect(() => median([1, 2])).toThrow();
  });
  test("a reference cell keeps the edges of a strict majority of frames, averaged", () => {
    const a = hist({ 0: [Q, 0, 0, 0, 0, 0, 0, 0], 1: [Q, 0, 0, 0, 0, 0, 0, 0] });
    const b = hist({ 0: [0, Q, 0, 0, 0, 0, 0, 0] });
    const none = hist({});
    const ref = buildReference([a, b, none]);
    expect(cell(ref, 0)).toEqual([Q / 2, Q / 2, 0, 0, 0, 0, 0, 0]); // 2 of 3
    expect(cell(ref, 1)).toEqual([0, 0, 0, 0, 0, 0, 0, 0]); // 1 of 3
    expect(cell(buildReference([a, none]), 0)).toEqual([0, 0, 0, 0, 0, 0, 0, 0]); // 1 of 2 is no majority
    expect(buildReference([a])).toEqual(a);
  });
});

describe("blobs", () => {
  const mask = Array.from({ length: CELLS }, (_, c) => c % 3 === 0);
  const reference = normalize(Array.from({ length: CELLS * BINS }, (_, i) => (i * 7919) % 13));

  test("round trips", () => {
    expect(decodeMask(encodeMask(mask))).toEqual(mask);
    expect(decodeReference(encodeReference(reference))).toEqual(reference);
    expect(encodeMask(mask).length).toBe(MASK_TAG.length + 2 + 18);
    expect(encodeReference(reference).length).toBe(REFERENCE_TAG.length + 5 + 2 * CELLS * BINS);
  });
  test("malformed blobs are refused as configuration errors (exit 78)", () => {
    const m = encodeMask(mask);
    const r = encodeReference(reference);
    const edit = (b: Uint8Array, at: number, v: number) => Uint8Array.from(b, (x, i) => (i === at ? v : x));
    const bad: [() => unknown, RegExp][] = [
      [() => decodeMask(edit(m, 0, 0x50)), /wrong tag/],
      [() => decodeMask(r), /wrong tag/],
      [() => decodeReference(m), /wrong tag/],
      [() => decodeMask(edit(m, MASK_TAG.length, 15)), /15x9 cells/],
      [() => decodeMask(m.subarray(0, m.length - 1)), /bytes/],
      [() => decodeMask(Uint8Array.from([...m, 0])), /bytes/],
      [() => decodeReference(edit(r, REFERENCE_TAG.length + 2, 9)), /9 bins/],
      [() => decodeReference(edit(r, REFERENCE_TAG.length + 3, 0x0f)), /scale 3840/],
      [() => decodeReference(r.subarray(0, r.length - 2)), /bytes/],
      [() => decodeReference(edit(r, r.length - 1, r[r.length - 1]! ^ 1)), /sums to/],
    ];
    for (const [f, why] of bad) {
      expect(f).toThrow(ViewBlobError);
      expect(f).toThrow(EngineRefusal);
      expect(f).toThrow(why);
    }
  });
  test("what a spec may pin: at least 36 mask cells, each with edges in the reference, and a threshold of 1..1000", () => {
    const first = (n: number) => Array.from({ length: CELLS }, (_, c) => c < n);
    expect(() => checkView(new Array(CELLS).fill(false), reference, 700)).toThrow(/the mask has 0 cells/);
    expect(() => checkView(first(MIN_MASK_CELLS - 1), reference, 700)).toThrow(ViewBlobError);
    expect(() => checkView(first(MIN_MASK_CELLS - 1), reference, 700)).toThrow(/35 cells, .* at least 36/);
    checkView(first(MIN_MASK_CELLS), reference, 700);
    const holed = Uint16Array.from(reference);
    holed.fill(0, 3 * BINS, 4 * BINS);
    expect(() => checkView(mask, holed, 700)).toThrow(/mask cells 3 have no edges/);
    for (const t of [0, 1001, 0.5]) {
      expect(() => checkView(mask, reference, t)).toThrow(EngineRefusal);
      expect(() => checkView(mask, reference, t)).toThrow(/threshold must be 1\.\.1000/);
    }
    checkView(mask, reference, 1);
    checkView(mask, reference, 1000);
  });
});
