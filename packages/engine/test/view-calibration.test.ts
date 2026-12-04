// The view calibration protocol's rules (TRACKER-DECISIONS.md, "view calibration protocol") on synthetic features and
// small pictures: the held-out refusal (also through the tool), the mask rule, leave-one-window-out, the threshold
// rule, the transforms and the synthetic pictures. No decoding here.

import { describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BINS,
  CELLS,
  features,
  frameScore,
  lowerMedian,
  MIN_MASK_CELLS,
  Q,
  type CellHistograms,
} from "../src/sobel-orientation";
import {
  blockTexture,
  calibrate,
  cellSimilarity,
  checkerboard,
  HeldOutRefusal,
  leaveOneOut,
  maskCells,
  maskPicture,
  maskRule,
  mirror,
  pixelNoise,
  refuseHeldOut,
  REPORTED_TRANSFORMS,
  REQUIRED_TRANSFORMS,
  SYNTHETICS,
  thresholdRule,
  translate,
  uniform,
  windowScore,
  xorshift32,
  zoom,
  zoomSource,
} from "../src/view-calibration";
import { buildReference } from "../src/sobel-orientation";

/** Features with each listed cell's whole weight in one bin, or spread evenly over several. */
const frame = (cells: Record<number, number | number[]>): CellHistograms => {
  const h = new Uint16Array(CELLS * BINS);
  for (const [c, bins] of Object.entries(cells)) {
    const bs = typeof bins === "number" ? [bins] : bins;
    bs.forEach((b, i) => (h[Number(c) * BINS + b] = Math.floor(Q / bs.length) + (i < Q % bs.length ? 1 : 0)));
  }
  return h;
};
const range = (n: number, from = 0) => Array.from({ length: n }, (_, i) => from + i);
const cellsIn = (cells: number[], bin: number) => frame(Object.fromEntries(cells.map((c) => [c, bin])));

describe("held-out data", () => {
  const sealed = "/x/spikes/s1-segments/out/ErHJBXTmm2Q/2026-12-04T10:59:55.000Z/C@95+heldout";

  test("a held-out capture, or anything inside one, is refused by name", () => {
    for (const p of [sealed, `${sealed}/`, `${sealed}/4620860.ts`, `${sealed}/report.json`, "out/x/C@95+HeldOut"])
      expect(() => refuseHeldOut(p)).toThrow(HeldOutRefusal);
    for (const p of ["/x/out/ErHJBXTmm2Q/2026-12-04T13:29:55.000Z/C@95+night", "/x/westframes/dMufmNEwXRc.ts"])
      expect(() => refuseHeldOut(p)).not.toThrow();
  });

  test("the tool refuses a manifest naming a held-out capture before reading anything", async () => {
    const dir = await mkdtemp(join(tmpdir(), "parallax-calib-"));
    const manifest = join(dir, "manifest.json");
    // The paths do not exist: a refusal can only come from the name, never from the contents.
    await Bun.write(
      manifest,
      JSON.stringify({
        camera: "Tokyo",
        video: "ErHJBXTmm2Q",
        zone: "JST",
        utcOffsetMinutes: 540,
        status: "provisional",
        spec: "missing-spec.json",
        positives: [join(dir, "a/C@95+night"), join(dir, "b/C@95+heldout")],
        negatives: [{ path: join(dir, "c/C@95"), required: true, note: "" }],
      }),
    );
    const proc = Bun.spawn(
      ["bun", join(import.meta.dir, "../scripts/calibrate-view.ts"), "--manifest", manifest, "--out", join(dir, "r")],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
    expect(code).not.toBe(0);
    expect(stderr).toContain("HeldOutRefusal");
    expect(stderr).toContain("b/C@95+heldout is a held-out capture");
    expect(await Bun.file(join(dir, "r.json")).exists()).toBe(false);
  });
});

describe("the mask rule", () => {
  test("the lower median", () => {
    expect(lowerMedian([3])).toBe(3);
    expect(lowerMedian([5, 1, 3])).toBe(3);
    expect(lowerMedian([4, 1, 3, 2])).toBe(2);
    expect(() => lowerMedian([])).toThrow();
  });

  test("a cell's similarity is the intersection of its histograms, 0 without edges in the frame", () => {
    const ref = frame({ 0: [0, 4] });
    expect(cellSimilarity(frame({ 0: 0 }), ref, 0)).toBe(Q / 2);
    expect(cellSimilarity(frame({ 0: [0, 4] }), ref, 0)).toBe(Q);
    expect(cellSimilarity(frame({}), ref, 0)).toBe(0);
  });

  test("keeps cells with edges in a strict majority of frames whose stability is in the upper half", () => {
    // Cells 0, 1: the same edge every frame. 2: a different edge every frame (overlay text). 3: edges in one frame of
    // three (a passing vehicle). 4: the same edge in two of three. 5: different edges in two of three.
    const frames = [
      frame({ 0: 0, 1: 2, 2: 0, 3: 0, 4: 6, 5: 0 }),
      frame({ 0: 0, 1: 2, 2: 2, 4: 6, 5: 4 }),
      frame({ 0: 0, 1: 2, 2: 4 }),
    ];
    const reference = buildReference(frames);
    const m = maskRule(frames, reference);
    // Stability: 0, 1, 4 → Q; 2 → 1365 (its reference is 1366/1365/1365 over bins 0, 2, 4); 5 → 2048.
    expect(m.stability.slice(0, 6)).toEqual([Q, Q, 1365, null, Q, 2048]);
    expect(m.edged).toBe(5);
    expect(m.cutoff).toBe(Q);
    expect(range(CELLS).filter((c) => m.mask[c])).toEqual([0, 1, 4]);
  });

  test("the cutoff is the lower median, so ties at it stay in", () => {
    // Four edged cells with stability Q, Q, 2048, 2048: lower median 2048, all four kept.
    const frames = [frame({ 0: 0, 1: 0, 2: 0, 3: 0 }), frame({ 0: 0, 1: 0, 2: 4, 3: 4 })];
    const m = maskRule(frames, buildReference(frames));
    expect(m.stability.slice(0, 4)).toEqual([Q, Q, 2048, 2048]);
    expect(m.cutoff).toBe(2048);
    expect(maskCells(m.mask)).toBe(4);
  });

  test("no cell with edges: an empty mask", () => {
    const m = maskRule([frame({})], buildReference([frame({})]));
    expect(m).toEqual({
      mask: new Array(CELLS).fill(false),
      edged: 0,
      stability: new Array(CELLS).fill(null),
      cutoff: null,
    });
  });

  test("the mask as a 16x9 picture", () => {
    const mask = range(CELLS).map((c) => c === 0 || c === 17 || c === CELLS - 1);
    expect(maskPicture(mask).split("\n")).toEqual([
      "#...............",
      ".#..............",
      ...new Array(6).fill("................"),
      "...............#",
    ]);
  });
});

describe("leave one window out", () => {
  const a = range(5).map(() => cellsIn(range(40), 0));
  const c = range(5).map(() => cellsIn(range(40), 4));

  test("a window is scored against the reference and mask of the other windows only", () => {
    const loo = leaveOneOut([a, a, c]);
    // c against a + a: no common edge. a against a + c: each cell half bin 0, half bin 4.
    expect(loo.map((l) => l.score)).toEqual([500, 500, 0]);
    expect(loo.map((l) => l.maskCells)).toEqual([40, 40, 40]);
    expect(loo[2]!.frames).toEqual([0, 0, 0, 0, 0]);
    // In sample, c would score far above its leave-one-out score.
    const all = calibrate([a, a, c]);
    expect(windowScore(c, all.reference, all.mask).score).toBe(333);
  });

  test("the window score is the median of the frames' scores", () => {
    const ref = cellsIn(range(40), 0);
    const mask = range(CELLS).map((c) => c < 40);
    const frames = [ref, ref, ref, frame({}), frame({})];
    expect(windowScore(frames, ref, mask)).toEqual({ score: 1000, frames: [1000, 1000, 1000, 0, 0] });
  });

  test("needs two windows", () => {
    expect(() => leaveOneOut([a])).toThrow(/at least 2 windows/);
  });
});

describe("the threshold rule", () => {
  test("pass at a margin of 100 or more, threshold midway rounded down", () => {
    expect(thresholdRule([900, 800], [700, 650], 40)).toEqual({
      verdict: "pass",
      p: 800,
      n: 700,
      margin: 100,
      threshold: 750,
    });
    expect(thresholdRule([801], [700], 40)).toMatchObject({ verdict: "pass", threshold: 750 });
  });

  test("a margin under 100 is insufficient; nothing is tuned", () => {
    expect(thresholdRule([799], [700], 40)).toMatchObject({ verdict: "insufficient", margin: 99 });
    expect(thresholdRule([600], [700], 40)).toMatchObject({ verdict: "insufficient", margin: -100 });
  });

  test("a final mask under the kind's minimum is insufficient", () => {
    expect(thresholdRule([900], [100], MIN_MASK_CELLS - 1)).toMatchObject({
      verdict: "insufficient",
      why: `final mask ${MIN_MASK_CELLS - 1} cells < ${MIN_MASK_CELLS}`,
    });
    expect(thresholdRule([900], [100], MIN_MASK_CELLS)).toMatchObject({ verdict: "pass" });
  });
});

describe("transforms", () => {
  // 4 x 3: rows 0..3, 10..13, 20..23.
  const p = { luma: Uint8Array.from([0, 1, 2, 3, 10, 11, 12, 13, 20, 21, 22, 23]), width: 4, height: 3 };

  test("translation moves the content, repeating the edge into the vacated pixels", () => {
    expect([...translate(p, 1, 0)]).toEqual([0, 0, 1, 2, 10, 10, 11, 12, 20, 20, 21, 22]);
    expect([...translate(p, -2, 0)]).toEqual([2, 3, 3, 3, 12, 13, 13, 13, 22, 23, 23, 23]);
    expect([...translate(p, 0, 1)]).toEqual([0, 1, 2, 3, 0, 1, 2, 3, 10, 11, 12, 13]);
    expect([...translate(p, 0, -1)]).toEqual([10, 11, 12, 13, 20, 21, 22, 23, 20, 21, 22, 23]);
  });

  test("zoom about the centre, nearest", () => {
    expect(range(4).map((x) => zoomSource(x, 4, 2, 1))).toEqual([1, 1, 2, 2]);
    // 1.25x of 1280: output pixel 0 (centre 0.5) samples 640 - 639.5 / 1.25 = 128.4, pixel 1279 samples 1151.6.
    expect([zoomSource(0, 1280, 5, 4), zoomSource(1279, 1280, 5, 4)]).toEqual([128, 1151]);
    expect([zoomSource(0, 720, 11, 10), zoomSource(719, 720, 11, 10)]).toEqual([33, 686]);
    expect([...zoom({ luma: Uint8Array.from(range(4)), width: 4, height: 1 }, 2, 1)]).toEqual([1, 1, 2, 2]);
    expect(() => zoom(p, 1, 1)).toThrow();
  });

  test("mirror", () => {
    expect([...mirror(p)]).toEqual([3, 2, 1, 0, 13, 12, 11, 10, 23, 22, 21, 20]);
  });

  test("the declared sets", () => {
    expect(REQUIRED_TRANSFORMS.map((t) => t.name)).toEqual([
      "shift 64 px right",
      "shift 64 px left",
      "shift 64 px down",
      "shift 64 px up",
      "zoom 1.25x",
      "mirror",
    ]);
    expect(REPORTED_TRANSFORMS.map((t) => t.name)).toEqual([
      ...["right", "left", "down", "up"].map((d) => `shift 16 px ${d}`),
      ...["right", "left", "down", "up"].map((d) => `shift 32 px ${d}`),
      ...["right", "left", "down", "up"].map((d) => `shift 48 px ${d}`),
      "zoom 1.1x",
    ]);
  });
});

describe("synthetic pictures", () => {
  test("xorshift32", () => {
    const next = xorshift32(1);
    expect([next(), next()]).toEqual([270369, 67634689]);
    expect(() => xorshift32(0)).toThrow();
  });

  test("blocks are uniform, the checkerboard alternates, random pictures are deterministic", () => {
    const b = blockTexture(32, 16, 8, 7);
    for (let y = 0; y < 16; y++)
      for (let x = 0; x < 32; x++) expect(b[y * 32 + x]).toBe(b[(y - (y % 8)) * 32 + (x - (x % 8))]);
    expect(new Set(b).size).toBeGreaterThan(1);
    expect(blockTexture(32, 16, 8, 7)).toEqual(b);
    const k = checkerboard(64, 32, 16);
    expect([k[0], k[16], k[16 * 64], k[16 * 64 + 16]]).toEqual([0, 255, 255, 0]);
    expect(pixelNoise(16, 9, 3)).toEqual(pixelNoise(16, 9, 3));
    expect(pixelNoise(16, 9, 3)).not.toEqual(pixelNoise(16, 9, 4));
  });

  test("the declared set: five frames each, the random ones distinct", () => {
    expect(SYNTHETICS.map((s) => s.name)).toEqual([
      "uniform grey 128",
      "black",
      "pixel noise",
      "8 px blocks",
      "16 px blocks",
      "16 px checkerboard",
    ]);
    const noise = SYNTHETICS[2]!.frames(160, 90);
    expect(noise.length).toBe(5);
    expect(new Set(noise.map((f) => f.join())).size).toBe(5);
    // Flat pictures have no edges, so they score 0 against any reference.
    const grey = features(uniform(1280, 720, 128), 1280, 720);
    const ref = cellsIn(range(CELLS), 0);
    expect(frameScore(grey, ref, new Array(CELLS).fill(true))).toBe(0);
  });
});
