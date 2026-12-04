// The view calibration protocol's rules (TRACKER-DECISIONS.md, "view calibration protocol" and its amendment "identity
// and aim, after the split") on synthetic features and small pictures: the held-out refusal (also through the tool,
// by name and by resolved path), the manifest's declared negatives, the overlay cells, identity's mask rule, leave-one-
// window-out and threshold rule, the sun's elevation and the appearance groups, aim's references, evaluations, tolerance
// and pass rule, both policies, every transform's output and the synthetic pictures. No capture is decoded here.

import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, symlink } from "node:fs/promises";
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
import {
  AIM_POLICY,
  AIM_TOLERANCE,
  aimMask,
  aimReference,
  aimRule,
  APPEARANCES,
  appearanceOf,
  checkDeclared,
  DECLARED_OTHER_CAMERAS,
  DIRECTIONS,
  evaluateAim,
  IDENTITY_POLICY,
  ManifestRefusal,
  midpoint,
  nearBoundary,
  OTHER_CAMERAS,
  overlayCells,
  pasteOverlays,
  REAIM_FROM,
  roll,
  ROLL_CONSTANTS,
  rollMap,
  sunElevation,
  TRANSFORMS,
  type AimEvaluation,
  type Manifest,
} from "../src/view-calibration";
import {
  AGREE_PERMILLE,
  AGREE_SHIFT,
  buildAppearance,
  edgeMap,
  frameAim,
  type AimFit,
  type AimResult,
  type EdgeMap,
} from "../src/edge-alignment";
import { GRID_H, GRID_W } from "../src/sobel-orientation";
import { scene, SCENE_H, SCENE_W } from "./support/scene";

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
/** No overlay cells. */
const NONE: boolean[] = new Array(CELLS).fill(false);
const ROOT = join(import.meta.dir, "../../..");
const SPEC = join(ROOT, "specs/d69b31465d76d6add3681e08de573545d72a1c725cc40a0b278ab421e733f8aa.json");
const TOOL = join(import.meta.dir, "../scripts/calibrate-view.ts");

/** A manifest of the declared target cameras and every declared other-camera negative, under `dir`. */
const manifestIn = (dir: string, status: "provisional" | "final" = "provisional"): Manifest => ({
  status,
  spec: SPEC,
  cameras: [
    {
      name: "Tokyo",
      video: "ErHJBXTmm2Q",
      zone: "JST",
      utcOffsetMinutes: 540,
      location: { lat: 35.694, lon: 139.703 },
      overlays: [{ x: 0, y: 0, w: 24, h: 20, what: "weather panel" }],
      positives: [join(dir, "t1/C@95+night"), join(dir, "t2/C@95+night")],
    },
    {
      name: "Jackson",
      video: "3MUS7A8OTXo",
      zone: "MST",
      utcOffsetMinutes: -420,
      location: { lat: 43.4799, lon: -110.7624 },
      overlays: [{ x: 0, y: 0, w: 160, h: 5, what: "title bar" }],
      positives: [join(dir, "j1/C@95+dev"), join(dir, "j2/C@95+calib")],
    },
  ],
  otherCameras: DECLARED_OTHER_CAMERAS.map((d) => ({
    path: d.capture ? join(dir, d.video, d.capture) : join(dir, "westframes", `${d.video}.ts`),
    note: "",
    ...(d.sameCameraAs ? { sameCameraAs: d.sameCameraAs } : {}),
  })),
});

/** Runs the tool on a manifest; its exit code and stderr. */
async function runTool(manifest: unknown, dir: string, ...args: string[]) {
  const path = join(dir, "manifest.json");
  await Bun.write(path, JSON.stringify(manifest));
  const proc = Bun.spawn(["bun", TOOL, "--manifest", path, "--out", join(dir, "r"), ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
  return { code, stderr, wrote: await Bun.file(join(dir, "r.json")).exists() };
}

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
    const manifest = manifestIn(dir);
    // The paths do not exist: a refusal can only come from the name, never from the contents.
    manifest.cameras[0]!.positives[1] = join(dir, "b/C@95+heldout");
    const { code, stderr, wrote } = await runTool(manifest, dir);
    expect(code).not.toBe(0);
    expect(stderr).toContain("HeldOutRefusal");
    expect(stderr).toContain("b/C@95+heldout is a held-out capture");
    expect(wrote).toBe(false);
  });

  test("the tool refuses a symlink to a held-out capture by its resolved path, before reading it (F1)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "parallax-calib-"));
    await mkdir(join(dir, "sealed/C@95+heldout"), { recursive: true });
    await mkdir(join(dir, "t1"), { recursive: true });
    await symlink(join(dir, "sealed/C@95+heldout"), join(dir, "t1/C@95+night"));
    // Nothing inside the target: a refusal can only come from the resolved path.
    const { code, stderr, wrote } = await runTool(manifestIn(dir), dir);
    expect(code).not.toBe(0);
    expect(stderr).toContain("HeldOutRefusal");
    expect(stderr).toContain("sealed/C@95+heldout is a held-out capture");
    expect(wrote).toBe(false);
  });

  test("the tool refuses --write-blobs unless the manifest is final (F3)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "parallax-calib-"));
    const { code, stderr, wrote } = await runTool(manifestIn(dir), dir, "--write-blobs", join(dir, "blobs"));
    expect(code).toBe(64);
    expect(stderr).toContain("--write-blobs needs a final manifest; this one is provisional");
    expect(wrote).toBe(false);
  });

  test("the tool refuses a manifest without a declared negative (F2)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "parallax-calib-"));
    const manifest = manifestIn(dir);
    manifest.otherCameras = manifest.otherCameras.filter(
      (o) => !o.path.endsWith("exkU6Rjn0vM/2026-12-03T22:48:00.000Z/C@95"),
    );
    const { code, stderr, wrote } = await runTool(manifest, dir);
    expect(code).not.toBe(0);
    expect(stderr).toContain("ManifestRefusal");
    expect(stderr).toContain("the declared negative exkU6Rjn0vM 2026-12-03T22:48:00.000Z/C@95 is not in the manifest");
    expect(wrote).toBe(false);
  });
});

describe("the manifest's declared negatives (F2)", () => {
  const dir = "/x/spikes";

  test("a manifest of the declared cameras and negatives is accepted, with extra negatives", () => {
    const m = manifestIn(dir);
    expect(() => checkDeclared(m)).not.toThrow();
    m.otherCameras.push({ path: "/x/other/C@95", note: "an extra camera" });
    expect(() => checkDeclared(m)).not.toThrow();
  });

  test("every declared negative must be listed", () => {
    for (let i = 0; i < DECLARED_OTHER_CAMERAS.length; i++) {
      const m = manifestIn(dir);
      m.otherCameras.splice(i, 1);
      expect(() => checkDeclared(m)).toThrow(ManifestRefusal);
    }
  });

  test("a declared negative's camera attribution cannot change", () => {
    const m = manifestIn(dir);
    const doU = m.otherCameras.find((o) => o.path.endsWith("DoUOrTJbIu4.ts"))!;
    delete doU.sameCameraAs;
    expect(() => checkDeclared(m)).toThrow(/DoUOrTJbIu4\.ts is the camera 3MUS7A8OTXo, not another camera/);
    const n = manifestIn(dir);
    n.otherCameras[0]!.sameCameraAs = "ErHJBXTmm2Q";
    expect(() => checkDeclared(n)).toThrow(/is another camera, not the camera ErHJBXTmm2Q/);
  });

  test("the target cameras are exactly the declared two", () => {
    const one = manifestIn(dir);
    one.cameras.pop();
    expect(() => checkDeclared(one)).toThrow(/the target cameras are ErHJBXTmm2Q, 3MUS7A8OTXo/);
    const three = manifestIn(dir);
    three.cameras.push({ ...three.cameras[0]!, video: "ZxCeWQ3Lcig" });
    expect(() => checkDeclared(three)).toThrow(ManifestRefusal);
  });

  test("an extra entry may not claim to be a camera that is not a target", () => {
    const m = manifestIn(dir);
    m.otherCameras.push({ path: "/x/other/C@95", note: "", sameCameraAs: "ZxCeWQ3Lcig" });
    expect(() => checkDeclared(m)).toThrow(/claims to be ZxCeWQ3Lcig/);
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
    const loo = leaveOneOut([a, a, c], NONE);
    // c against a + a: no common edge. a against a + c: each cell half bin 0, half bin 4.
    expect(loo.map((l) => l.score)).toEqual([500, 500, 0]);
    expect(loo.map((l) => l.maskCells)).toEqual([40, 40, 40]);
    expect(loo[2]!.frames).toEqual([0, 0, 0, 0, 0]);
    // In sample, c would score far above its leave-one-out score.
    const all = calibrate([a, a, c], NONE);
    expect(windowScore(c, all.reference, all.mask).score).toBe(333);
  });

  test("the window score is the median of the frames' scores", () => {
    const ref = cellsIn(range(40), 0);
    const mask = range(CELLS).map((c) => c < 40);
    const frames = [ref, ref, ref, frame({}), frame({})];
    expect(windowScore(frames, ref, mask)).toEqual({ score: 1000, frames: [1000, 1000, 1000, 0, 0] });
  });

  test("needs two windows", () => {
    expect(() => leaveOneOut([a], NONE)).toThrow(/at least 2 windows/);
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

describe("overlay rectangles", () => {
  const tokyo = [{ x: 0, y: 0, w: 24, h: 20, what: "weather panel" }];
  const jackson = [{ x: 0, y: 0, w: 160, h: 5, what: "title bar" }];
  const cells = (m: readonly boolean[]) => range(CELLS).filter((c) => m[c]);

  test("a cell is an overlay cell iff it shares a grid pixel with a rectangle", () => {
    expect(cells(overlayCells(tokyo))).toEqual([0, 1, 2, 16, 17, 18]);
    expect(cells(overlayCells(jackson))).toEqual(range(16));
    // One grid pixel into a cell is enough; touching its edge from outside is not.
    expect(cells(overlayCells([{ x: 9, y: 9, w: 1, h: 1, what: "" + "p" }]))).toEqual([0]);
    expect(cells(overlayCells([{ x: 10, y: 10, w: 1, h: 1, what: "p" }]))).toEqual([17]);
    expect(cells(overlayCells([{ x: 9, y: 9, w: 2, h: 2, what: "p" }]))).toEqual([0, 1, 16, 17]);
    expect(cells(overlayCells([]))).toEqual([]);
    expect(cells(aimMask(tokyo))).toEqual(range(CELLS).filter((c) => ![0, 1, 2, 16, 17, 18].includes(c)));
  });

  test("a rectangle outside the grid is refused", () => {
    expect(() => overlayCells([{ x: 150, y: 0, w: 11, h: 1, what: "p" }])).toThrow(/not a rectangle/);
    expect(() => overlayCells([{ x: 0, y: 85, w: 1, h: 6, what: "p" }])).toThrow(/not a rectangle/);
    expect(() => overlayCells([{ x: 0, y: 0, w: 0, h: 1, what: "p" }])).toThrow(/not a rectangle/);
  });

  test("identity's mask: the mask rule's cutoff over every edged cell, then the overlay cells removed", () => {
    // Cells 0..3 stable (Q), cells 4..7 half stable (2048): cutoff 2048 keeps all eight. Removing cells 0 and 1 as
    // overlays leaves six, and does not move the cutoff.
    const frames = [
      frame(Object.fromEntries(range(8).map((c) => [c, 0]))),
      frame({ 0: 0, 1: 0, 2: 0, 3: 0, 4: 4, 5: 4, 6: 4, 7: 4 }),
    ];
    const overlay = range(CELLS).map((c) => c < 2);
    const { mask, cutoff } = calibrate([frames], overlay);
    expect(cutoff).toBe(2048);
    expect(cells(mask)).toEqual([2, 3, 4, 5, 6, 7]);
    expect(cells(calibrate([frames], NONE).mask)).toEqual(range(8));
    // Leave one out removes them too.
    const loo = leaveOneOut([[frames[0]!], [frames[0]!]], overlay);
    expect(loo.map((l) => l.maskCells)).toEqual([6, 6]);
    expect(() => calibrate([frames], [true])).toThrow(/an excluded set has 144 cells/);
  });

  test("the overlay is pasted back unshifted, in pixels of the grid's boxes", () => {
    // 320 x 180: b = 2. Overlay (1, 2, 3, 1) grid pixels = pixels x 2..7, y 4..5.
    const [w, h] = [320, 180];
    const original = pixelNoise(w, h, 5);
    const moved = translate({ luma: original, width: w, height: h }, 64, 0);
    const out = pasteOverlays({ luma: original, width: w, height: h }, moved, [{ x: 1, y: 2, w: 3, h: 1, what: "p" }]);
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        const inside = x >= 2 && x < 8 && y >= 4 && y < 6;
        expect(out[y * w + x]).toBe((inside ? original : moved)[y * w + x]!);
      }
    expect(() => pasteOverlays({ luma: original, width: 300, height: 180 }, moved, [])).toThrow(/not 160b x 90b/);
  });
});

describe("every transform's output", () => {
  // 640 x 360 (b = 4): one bright pixel on black, placed so that every move keeps it in the picture.
  const [w, h] = [640, 360];
  const dot = (x: number, y: number) => {
    const p = new Uint8Array(w * h);
    p[y * w + x] = 255;
    return p;
  };
  const where = (p: Uint8Array) => {
    const i = p.indexOf(255);
    return [i % w, Math.floor(i / w)];
  };
  const byName = (name: string) => {
    const t = TRANSFORMS.find((t) => t.name === name);
    if (!t) throw new Error(`no transform ${name}`);
    return t;
  };
  const window = (
    pictures: Uint8Array[],
    overlays = [] as { x: number; y: number; w: number; h: number; what: string }[],
  ) => ({ pictures, width: w, height: h, overlays });
  const five = () => range(5).map(() => dot(300, 170));
  const moves = (d: number) =>
    [
      ["right", d, 0],
      ["left", -d, 0],
      ["down", 0, d],
      ["up", 0, -d],
    ] as const;

  test("each shift moves the content its own way: right +x, left -x, down +y, up -y", () => {
    expect(DIRECTIONS.map(([d]) => d)).toEqual(["right", "left", "down", "up"]);
    for (const d of [16, 32, 48, 64])
      for (const [dir, dx, dy] of moves(d)) {
        const out = byName(`shift ${d} px ${dir}`).apply(window(five()));
        expect(out.map(where)).toEqual(range(5).map(() => [300 + dx, 170 + dy]));
      }
  });

  test("a mid-window re-aim moves pictures 4 and 5 only, by 64 or 160 px in each direction", () => {
    expect(REAIM_FROM).toBe(3);
    for (const d of [64, 160])
      for (const [dir, dx, dy] of moves(d)) {
        const out = byName(`re-aim mid-window ${d} px ${dir}`).apply(window(five()));
        expect(out.map(where)).toEqual([
          [300, 170],
          [300, 170],
          [300, 170],
          [300 + dx, 170 + dy],
          [300 + dx, 170 + dy],
        ]);
      }
    expect(() => byName("re-aim mid-window 64 px right").apply(window([dot(1, 1)]))).toThrow(/has 5 pictures, not 1/);
  });

  test("the overlay-preserving shift moves the picture and keeps the overlay where it was (M2)", () => {
    // Overlay (0, 0, 24, 20) grid pixels = pixels x < 96, y < 80 at b = 4.
    const overlays = [{ x: 0, y: 0, w: 24, h: 20, what: "panel" }];
    const p = pixelNoise(w, h, 9);
    for (const [dir, dx, dy] of moves(64)) {
      const [out] = byName(`overlay-preserving shift 64 px ${dir}`).apply(window([p], overlays));
      const moved = translate({ luma: p, width: w, height: h }, dx, dy);
      const expected = Uint8Array.from(moved, (v, i) => (i % w < 96 && Math.floor(i / w) < 80 ? p[i]! : v));
      expect(out).toEqual(expected);
      // And the scene outside the overlay did move: a dot there goes the declared way.
      expect(
        where(byName(`overlay-preserving shift 64 px ${dir}`).apply(window([dot(300, 170)], overlays))[0]!),
      ).toEqual([300 + dx, 170 + dy]);
    }
  });

  test("the zooms, the mirror and the rolls are the declared ones, picture by picture", () => {
    const pictures = five();
    const p = { luma: pictures[0]!, width: w, height: h };
    expect(byName("zoom 1.1x").apply(window(pictures))).toEqual(pictures.map(() => zoom(p, 11, 10)));
    expect(byName("zoom 1.25x").apply(window(pictures))).toEqual(pictures.map(() => zoom(p, 5, 4)));
    expect(byName("mirror").apply(window(pictures))).toEqual(pictures.map(() => mirror(p)));
    for (const d of [2, -2, 5, -5])
      expect(byName(`roll ${d > 0 ? "+" : ""}${d} deg`).apply(window(pictures))).toEqual(
        pictures.map(() => roll(p, d)),
      );
  });

  test("the declared set of transforms", () => {
    const dirs = ["right", "left", "down", "up"];
    expect(TRANSFORMS.map((t) => t.name)).toEqual([
      ...[16, 32, 48, 64].flatMap((d) => dirs.map((dir) => `shift ${d} px ${dir}`)),
      "zoom 1.1x",
      "zoom 1.25x",
      "roll +2 deg",
      "roll -2 deg",
      "roll +5 deg",
      "roll -5 deg",
      "mirror",
      ...[64, 160].flatMap((d) => dirs.map((dir) => `re-aim mid-window ${d} px ${dir}`)),
      ...dirs.map((dir) => `overlay-preserving shift 64 px ${dir}`),
    ]);
  });
});

describe("roll", () => {
  test("the fixed-point constants are round(65536 cos) and round(65536 sin) of the declared angles", () => {
    for (const d of [2, 5]) {
      const r = (d * Math.PI) / 180;
      expect(ROLL_CONSTANTS[d]).toEqual([Math.round(65536 * Math.cos(r)), Math.round(65536 * Math.sin(r))]);
    }
    expect(() => roll({ luma: new Uint8Array(4), width: 2, height: 2 }, 3)).toThrow(/no declared roll of 3 degrees/);
  });

  test("the map: a quarter turn clockwise takes the top row to the right column", () => {
    // 4 x 4, c = 0, s = 65536: output (x, y) takes source (y, 3 - x).
    const map = rollMap(4, 4, 0, 65536);
    expect([...map]).toEqual(range(16).map((i) => (3 - (i % 4)) * 4 + Math.floor(i / 4)));
    const p = Uint8Array.from(range(16));
    const out = Uint8Array.from(map, (i) => p[i]!);
    // Top row 0 1 2 3 is now the right column, top to bottom.
    expect([out[3], out[7], out[11], out[15]]).toEqual([0, 1, 2, 3]);
    // Anticlockwise: the top row goes to the left column, bottom to top.
    const anti = Uint8Array.from(rollMap(4, 4, 0, -65536), (i) => p[i]!);
    expect([anti[12], anti[8], anti[4], anti[0]]).toEqual([0, 1, 2, 3]);
    // The identity leaves every pixel in place; a map is computed once per size and angle.
    expect([...rollMap(4, 4, 65536, 0)]).toEqual(range(16));
    expect(rollMap(4, 4, 0, 65536)).toBe(map);
  });

  test("vacated corners repeat the nearest edge pixel", () => {
    // A 45-degree turn of 4 x 4 reaches outside the picture at the corners: clamped, never out of range.
    const map = rollMap(4, 4, 46341, 46341);
    for (const i of map) expect(i >= 0 && i < 16).toBe(true);
    // Output (0, 0) is (-1.5, -1.5) from the centre; turned back 45 degrees it is (-2.12, 0): x clamped to 0, y 2.
    const [x, y] = [map[0]! % 4, Math.floor(map[0]! / 4)];
    expect([x, y]).toEqual([0, 2]);
  });

  test("its sign is edge_alignment_v1's: +2 degrees measures a clockwise roll of about tan 2 degrees", () => {
    const P = scene(7);
    const ref = buildAppearance([edgeMap(P, SCENE_W, SCENE_H)], new Array(CELLS).fill(true));
    const fit = (deg: number) =>
      frameAim(edgeMap(roll({ luma: P, width: SCENE_W, height: SCENE_H }, deg), SCENE_W, SCENE_H), ref).fit!;
    expect(fit(2).rollPermille).toBeGreaterThanOrEqual(30);
    expect(fit(2).rollPermille).toBeLessThanOrEqual(40);
    expect(fit(-2).rollPermille).toBeLessThanOrEqual(-30);
    expect(fit(-2).rollPermille).toBeGreaterThanOrEqual(-40);
  });
});

describe("the sun's elevation and the appearance groups", () => {
  const TOKYO = [35.694, 139.703] as const;
  const JACKSON = [43.4799, -110.7624] as const;
  const at = ([lat, lon]: readonly [number, number], iso: string) => sunElevation(lat, lon, Date.parse(iso));

  // Published values (timeanddate.com, December 2026, local times to the minute, altitude to 0.1°): sunrise and sunset
  // at -0.833° (refraction and the sun's radius), civil twilight at -6°. The series is good to about 0.2° and a
  // published minute is about 0.15° here: 0.3° allowed.
  test.each([
    ["Tokyo sunrise 4 Dec 06:34 JST", TOKYO, "2026-12-03T21:34:00Z", -0.833],
    ["Tokyo civil dawn 4 Dec 06:06 JST", TOKYO, "2026-12-03T21:06:00Z", -6],
    ["Tokyo sunset 4 Dec 16:27 JST", TOKYO, "2026-12-04T07:27:00Z", -0.833],
    ["Tokyo civil dusk 4 Dec 16:55 JST", TOKYO, "2026-12-04T07:55:00Z", -6],
    ["Tokyo solar noon 4 Dec 11:31 JST, 32.1°", TOKYO, "2026-12-04T02:31:00Z", 32.1],
    ["Jackson sunrise 4 Dec 07:39 MST", JACKSON, "2026-12-04T14:39:00Z", -0.833],
    ["Jackson civil dawn 4 Dec 07:07 MST", JACKSON, "2026-12-04T14:07:00Z", -6],
    ["Jackson sunset 4 Dec 16:47 MST", JACKSON, "2026-12-04T23:47:00Z", -0.833],
    ["Jackson civil dusk 4 Dec 17:19 MST", JACKSON, "2026-12-05T00:19:00Z", -6],
    ["Jackson solar noon 4 Dec 12:13 MST, 24.2°", JACKSON, "2026-12-04T19:13:00Z", 24.2],
  ] as const)("%s", (_, place, iso, published) => {
    expect(Math.abs(at(place, iso) - published)).toBeLessThanOrEqual(0.3);
  });

  test("the first probe's figures, computed by the same series", () => {
    expect(at(TOKYO, "2026-12-03T20:30:30Z").toFixed(2)).toBe("-12.82");
    expect(at(TOKYO, "2026-12-03T22:44:30Z").toFixed(2)).toBe("11.18");
  });

  test("groups: day > 0, twilight -6..0 both ends included, night < -6; boundaries flagged within 0.5", () => {
    expect(APPEARANCES).toEqual(["day", "twilight", "night"]);
    expect([0.001, 0, -3, -6, -6.001].map(appearanceOf)).toEqual(["day", "twilight", "twilight", "twilight", "night"]);
    expect([0.5, -0.5, -5.5, -6.5, 0.51, -5.49, -6.51].map(nearBoundary)).toEqual([
      true,
      true,
      true,
      true,
      false,
      false,
      false,
    ]);
    expect(midpoint({ startMs: 0, endMs: 70_001 })).toBe(35_000);
  });
});

describe("aim's references, evaluations and pass rule", () => {
  const ALL: boolean[] = new Array(CELLS).fill(true);
  /** An edge map with an edge of bin 0 at each listed pixel. */
  const edges = (...pixels: number[]): EdgeMap => {
    const m = new Uint8Array(GRID_W * GRID_H);
    for (const p of pixels) m[p] = 1;
    return m;
  };
  const day1 = { appearance: "day" as const, maps: [edges(200)] };
  const day2 = { appearance: "day" as const, maps: [edges(300)] };
  const night = { appearance: "night" as const, maps: [edges(400)] };

  test("one map per non-empty group, in the order day, twilight, night; the held-out window's group rebuilt without it", () => {
    const all = aimReference([night, day1, day2], ALL);
    expect(all.appearances).toEqual(["day", "night"]);
    // A strict majority of the day group's two frames: neither pixel; the night map holds its one edge.
    expect(all.reference.map((m) => [...m.keys()].filter((p) => m[p] !== 0))).toEqual([[], [400]]);
    expect(all.noSibling).toBe(false);
    const withoutDay1 = aimReference([night, day1, day2], ALL, 1);
    expect(withoutDay1.appearances).toEqual(["day", "night"]);
    expect(withoutDay1.reference[0]![300]).toBe(1);
    expect(withoutDay1.noSibling).toBe(false);
    const withoutNight = aimReference([night, day1, day2], ALL, 0);
    expect(withoutNight.appearances).toEqual(["day"]);
    expect(withoutNight.noSibling).toBe(true);
    expect(() => aimReference([night], ALL, 0)).toThrow(/at least one window/);
  });

  test("the reference is masked: overlay cells never vote", () => {
    const m = aimReference(
      [{ appearance: "day", maps: [edges(5 * GRID_W + 5, 50 * GRID_W + 50)] }],
      aimMask([{ x: 0, y: 0, w: 1, h: 1, what: "p" }]),
    );
    expect(m.reference[0]![5 * GRID_W + 5]).toBe(0);
    expect(m.reference[0]![50 * GRID_W + 50]).toBe(1);
  });

  test("the tolerance is twice the agreement steps: 2 grid pixels, 34 and 34 permille", () => {
    expect(AIM_TOLERANCE).toEqual({
      maxShift: 2 * AGREE_SHIFT,
      maxScale: 2 * AGREE_PERMILLE,
      maxRoll: 2 * AGREE_PERMILLE,
    });
    expect(AIM_TOLERANCE).toEqual({ maxShift: 2, maxScale: 34, maxRoll: 34 });
  });

  test("a window is evaluated against each map alone and under the kind's selection (L1)", () => {
    const P = scene(7);
    const Q2 = scene(99);
    const maps = [
      buildAppearance([edgeMap(Q2, SCENE_W, SCENE_H)], ALL),
      buildAppearance([edgeMap(P, SCENE_W, SCENE_H)], ALL),
    ];
    const moved = range(5).map(() => translate({ luma: P, width: SCENE_W, height: SCENE_H }, 64, 0));
    const ev = evaluateAim({ pictures: moved, width: SCENE_W, height: SCENE_H }, maps, ["day", "night"], AIM_TOLERANCE);
    expect(ev.map((e) => e.against)).toEqual(["map 0 (day)", "map 1 (night)", "selection"]);
    // Unmeasured against the other scene, 8 grid pixels against its own, and the selection picks its own: no match.
    expect(ev[0]!.result.fit).toBeNull();
    expect(ev[1]!.result.fit).toEqual({ tx: 8, ty: 0, scalePermille: 0, rollPermille: 0 });
    expect(ev[2]!.result.reference).toBe(1);
    expect(ev.map((e) => e.matches)).toEqual([false, false, false]);
  });

  const result = (fit: AimFit | null, measuredFrames = fit ? 5 : 0): AimResult => ({
    fit,
    measuredFrames,
    agree: true,
    validRegions: [9, 9, 9, 9, 9],
    reference: 0,
    measuredByMap: [measuredFrames],
  });
  const at0 = { tx: 0, ty: 0, scalePermille: 0, rollPermille: 0 };
  const evals = (...fits: (AimFit | null)[]): AimEvaluation[] =>
    fits.map((f, k) => ({
      against: k === fits.length - 1 ? "selection" : `map ${k}`,
      result: result(f),
      matches: f !== null && Math.abs(f.tx) <= 2 && Math.abs(f.ty) <= 2,
    }));
  const pos = (name: string, f: AimFit | null, frames?: number) => ({
    name,
    result: result(f, frames),
    matches: f !== null && Math.abs(f.tx) <= 2,
  });

  test("passes when every positive is within the tolerance and every required negative fails everywhere", () => {
    const v = aimRule(
      null,
      [pos("a", at0), pos("b", { ...at0, tx: 2 }, 4)],
      [{ name: "shift", evaluations: evals(null, { ...at0, tx: 8 }, { ...at0, tx: 8 }) }],
    );
    expect(v).toEqual({ verdict: "pass", failures: [], availability: { windows: 2, of: 2, frames: 9, ofFrames: 10 } });
  });

  test("a required negative matching against any one map alone fails the rule, though the selection does not match", () => {
    const v = aimRule(
      null,
      [pos("a", at0)],
      [{ name: "overlay shift", evaluations: evals({ ...at0, tx: 1 }, null, null) }],
    );
    expect(v.verdict).toBe("fail");
    expect(v.failures).toEqual(["required negative overlay shift matches against map 0: (1, 0, 0, 0)"]);
  });

  test("an unmeasured or moved positive, or a refused reference, fails it; availability counts measured windows and frames", () => {
    const v = aimRule(
      "map 1 has 2 regions",
      [pos("a", null), pos("b", { ...at0, tx: 3 }), pos("c", at0, 4)],
      [{ name: "n", evaluations: evals(null, null) }],
    );
    expect(v.failures).toEqual([
      "final reference refused: map 1 has 2 regions",
      "positive a: unmeasured",
      "positive b: outside tolerance (3, 0, 0, 0)",
    ]);
    expect(v.availability).toEqual({ windows: 2, of: 3, frames: 9, ofFrames: 15 });
    expect(() => aimRule(null, [], [])).toThrow();
  });
});

describe("each check's policy (F5)", () => {
  const known = new Set([OTHER_CAMERAS, ...TRANSFORMS.map((t) => t.name), ...SYNTHETICS.map((s) => s.name)]);
  const dirs = ["right", "left", "down", "up"];

  test("identity requires other cameras, the mirror and the synthetics; it reports shifts, zooms and rolls", () => {
    expect(IDENTITY_POLICY.kind).toBe("sobel_orientation_v1");
    expect(IDENTITY_POLICY.required).toEqual([
      OTHER_CAMERAS,
      "mirror",
      "uniform grey 128",
      "black",
      "pixel noise",
      "8 px blocks",
      "16 px blocks",
      "16 px checkerboard",
    ]);
    expect(IDENTITY_POLICY.reported).toEqual([
      ...[16, 32, 48, 64].flatMap((d) => dirs.map((dir) => `shift ${d} px ${dir}`)),
      "zoom 1.1x",
      "zoom 1.25x",
      "roll +2 deg",
      "roll -2 deg",
      "roll +5 deg",
      "roll -5 deg",
    ]);
  });

  test("aim requires other cameras, 64 px shifts, zoom 1.25x, rolls of 5 degrees, mid-window re-aims and M2", () => {
    expect(AIM_POLICY.kind).toBe("edge_alignment_v1");
    expect(AIM_POLICY.required).toEqual([
      OTHER_CAMERAS,
      ...dirs.map((dir) => `shift 64 px ${dir}`),
      "zoom 1.25x",
      "roll +5 deg",
      "roll -5 deg",
      ...[64, 160].flatMap((d) => dirs.map((dir) => `re-aim mid-window ${d} px ${dir}`)),
      ...dirs.map((dir) => `overlay-preserving shift 64 px ${dir}`),
    ]);
    expect(AIM_POLICY.reported).toEqual([
      ...[16, 32, 48].flatMap((d) => dirs.map((dir) => `shift ${d} px ${dir}`)),
      "zoom 1.1x",
      "roll +2 deg",
      "roll -2 deg",
    ]);
  });

  test("every name is a declared negative, and none is both required and reported", () => {
    for (const p of [IDENTITY_POLICY, AIM_POLICY]) {
      for (const n of [...p.required, ...p.reported]) expect(known.has(n)).toBe(true);
      expect(p.required.filter((n) => p.reported.includes(n))).toEqual([]);
    }
  });
});
