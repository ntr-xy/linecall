// sobel_orientation_v1 through the pinned decoder and the engine: the luma it scores, which segments it decodes, and
// the Readings it leads to. The window is the Boston vector segment repeated (as in engine.test.ts); detection is
// replaced by a stub, so no inference runs. IdentityAndAim (both kinds on one decode) on synthetic pictures.

import { describe, expect, test } from "bun:test";
import { decodeSpec, encodeSpec, ReadingV1, type Spec } from "@parallax/core";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Deadline } from "../src/deadline";
import { FfmpegDecoder } from "../src/decode";
import { buildAppearance, edgeMap, encodeAimReference } from "../src/edge-alignment";
import { Engine } from "../src/engine";
import { EngineRefusal } from "../src/errors";
import type { Decoder, Detector, FramePlan } from "../src/pipeline";
import { validateSegment, type FetchedSegment } from "../src/segment";
import {
  BINS,
  CELLS,
  encodeMask,
  encodeReference,
  features,
  frameScore,
  ViewBlobError,
  windowScore,
  type CellHistograms,
} from "../src/sobel-orientation";
import { blobPath, IdentityAndAim, loadBlob, SobelOrientationV1, storeBlob, type AimView } from "../src/view";
import { translate } from "../src/view-calibration";
import { selectWindow, type SegmentInfo } from "../src/window";
import { scene } from "./support/scene";

const ROOT = join(import.meta.dir, "../../..");
const MODELS = join(ROOT, "models");
const tokyo = decodeSpec(
  await Bun.file(join(ROOT, "specs/59087726df9770ef2ddc324782b28edc11d90da0502eee3d7a0df561800956d9.json")).bytes(),
);
const rung = tokyo.spec.source.rung;
const SEGMENT = await Bun.file(join(ROOT, "vectors/mpegts/boston-4849211-itag95-whole.mpegts")).bytes();
const START = Date.parse("2026-12-03T22:44:00Z");
const INDEX: SegmentInfo[] = Array.from({ length: 40 }, (_, i) => ({
  sq: 500 + i,
  pdtMs: START - 10_000 + 2000 * i,
  durMs: 2000,
}));
const fetched = (s: SegmentInfo): FetchedSegment => ({
  ...s,
  bytes: SEGMENT,
  payloadHash: validateSegment(SEGMENT, s, rung),
});
const source = {
  description: "boston x40",
  locator: { platform: "youtube" as const, id: tokyo.spec.source.video },
  plan: async (range: Parameters<typeof selectWindow>[1]) => {
    const sel = selectWindow(INDEX, range);
    if (!sel.ok) throw new Error(sel.reason);
    return sel.segments;
  },
  fetch: async (s: SegmentInfo) => fetched(s),
};
const sha = (b: Uint8Array) => new Bun.CryptoHasher("sha256").update(b).digest("hex");
const edgedCells = (h: CellHistograms) =>
  Array.from({ length: CELLS }, (_, c) => h.subarray(c * BINS, (c + 1) * BINS).some((v) => v > 0));

const decoder = await FfmpegDecoder.create(tokyo.spec.decode);
const soon = () => Deadline.after(60_000);
/** The pinned decoder, recording every call; detection plans get `detectionFrames` stub frames instead. */
const recording = (inner: Decoder, detectionFrames = 0) => {
  const calls: { sqs: number[]; plan: FramePlan }[] = [];
  const d: Decoder = {
    async *frames(segments, plan, deadline) {
      calls.push({ sqs: segments.map((s) => s.sq), plan });
      if (plan.pixelFormat === "luma") yield* inner.frames(segments, plan, deadline);
      else for (let k = 0; k < detectionFrames; k++) yield { index: 3 * k, pixels: new Uint8Array(1) };
    },
  };
  return { decoder: d, calls };
};

// The Boston segment's first frame, and a reference of another view (stripes).
let boston!: CellHistograms;
let bostonLuma!: Uint8Array;
for await (const f of decoder.frames(
  [fetched(INDEX[0]!)],
  {
    firstSampled: 0,
    sampleEvery: 60,
    crop: { x: 0, y: 0, w: 1280, h: 720 },
    scale: { w: 1280, h: 720 },
    pad: { w: 1280, h: 720, gray: 0 },
    pixelFormat: "luma",
  },
  soon(),
)) {
  // The decoded Y plane of frame 0, as `-pix_fmt yuv420p` gives it.
  expect(sha(f.pixels)).toBe("f9984a387a05d0bbe612288af537a40afab83bf8850a246a5d9d07023f47d184");
  bostonLuma = f.pixels;
  boston = features(f.pixels, 1280, 720);
}
// Vertical stripes 160 px wide: edges in 126 cells.
const stripes = new Uint8Array(1280 * 720).map((_, i) => ((i % 1280) % 320 < 160 ? 16 : 235));
const elsewhere = features(stripes, 1280, 720);

const blobs = await mkdtemp(join(tmpdir(), "parallax-view-"));
const sobel = async (reference: CellHistograms, threshold = 700) => ({
  kind: "sobel_orientation_v1" as const,
  mask: await storeBlob(blobs, encodeMask(edgedCells(reference))),
  reference: await storeBlob(blobs, encodeReference(reference)),
  threshold,
});
const withView = (view: Spec["view"]) => encodeSpec({ ...structuredClone(tokyo.spec), view });

test("the features of the vector segment's first frame are pinned", () => {
  expect(sha(encodeReference(boston))).toBe("26c60c12ce20340b52b96f024ec0cb7fe7bb1a21c9cf3488d6cac9fd53a5fa0f");
  expect(edgedCells(boston).filter(Boolean).length).toBe(94);
});

test("blobs load by sha256 from the blobs directory; missing or altered bytes are refused", async () => {
  const dir = await mkdtemp(join(tmpdir(), "parallax-blobs-"));
  const mask = encodeMask(edgedCells(boston));
  const pin = await storeBlob(dir, mask);
  expect(pin).toBe(sha(mask));
  expect(await loadBlob(dir, pin)).toEqual(mask);
  await expect(loadBlob(dir, "0".repeat(64))).rejects.toThrow(/does not exist/);
  await writeFile(blobPath(dir, pin), encodeMask(edgedCells(elsewhere)));
  await expect(loadBlob(dir, pin)).rejects.toThrow(ViewBlobError);
  await expect(loadBlob(dir, pin)).rejects.toThrow(/has sha256 [0-9a-f]{64}, the spec pins/);
});

describe("the check", () => {
  const segments = INDEX.slice(2, 38).map(fetched); // the 36 segments of the tracking range (sq 502..537)

  test("decodes five evenly spaced segments, each alone, to their first frame's luma", async () => {
    const check = await SobelOrientationV1.load(await sobel(boston), rung, blobs);
    const { decoder: d, calls } = recording(decoder);
    expect(await check.check(segments, d, soon())).toEqual({
      matches: true,
      view: { kind: "sobel_orientation_v1", score: 1000, threshold: 700 },
    });
    // Positions 3, 10, 18, 25, 32 of the 36.
    expect(calls.map((c) => c.sqs)).toEqual([[505], [512], [520], [527], [534]]);
    expect(calls.every((c) => c.plan.pixelFormat === "luma" && c.plan.sampleEvery === 60)).toBe(true);
  });

  test("the median of the five: two black frames cannot move it, three can", async () => {
    // Segments whose first frame is the Boston one or black; one of them 5 s long (150 frames at 30 fps).
    const black = new Uint8Array(1280 * 720).fill(16);
    const plans: number[] = [];
    const frames = (blackSqs: number[]): Decoder => ({
      async *frames(segments, plan) {
        plans.push(plan.sampleEvery);
        yield { index: 0, pixels: blackSqs.includes(segments[0]!.sq) ? black : bostonLuma };
      },
    });
    const window = INDEX.slice(0, 5).map((s, i) => ({ ...fetched(s), durMs: i === 2 ? 5000 : 2000 }));
    const check = await SobelOrientationV1.load(await sobel(boston), rung, blobs);
    expect((await check.check(window, frames([500, 503]), soon())).view).toMatchObject({ score: 1000 });
    expect(await check.check(window, frames([500, 502, 503]), soon())).toMatchObject({
      matches: false,
      view: { score: 0 },
    });
    expect(plans.slice(0, 5)).toEqual([60, 60, 150, 60, 60]);
  });

  test("another view scores low and does not match", async () => {
    const check = await SobelOrientationV1.load(await sobel(elsewhere), rung, blobs);
    const outcome = await check.check(segments, decoder, soon());
    const score = frameScore(boston, elsewhere, edgedCells(elsewhere));
    expect(score).toBeLessThan(700);
    expect(outcome).toEqual({ matches: false, view: { kind: "sobel_orientation_v1", score, threshold: 700 } });
  });

  test("a threshold of 0 (every window would match) is refused", async () => {
    await expect(SobelOrientationV1.load(await sobel(boston, 0), rung, blobs)).rejects.toThrow(
      /threshold must be 1\.\.1000, not 0/,
    );
  });

  test("a rung without a 160b x 90b grid is refused", async () => {
    const view = await sobel(boston);
    await expect(SobelOrientationV1.load(view, { ...rung, width: 854, height: 480 }, blobs)).rejects.toThrow(
      /no grid for a 854x480 rung/,
    );
  });
});

describe("the engine", () => {
  const detector: Detector = {
    geometry: {
      crop: { x: 0, y: 0, w: 1, h: 1 },
      scale: { w: 1, h: 1 },
      pad: { w: 1, h: 1, gray: 0 },
      pixelFormat: "bgr24",
    },
    detect: async () => [],
  };
  /** The spec's own parts, with detection stubbed: 720 sampled frames, no detections. */
  const engine = async (spec: ReturnType<typeof withView>) => {
    const parts = await Engine.parts(spec, { modelsDir: MODELS, blobsDir: blobs });
    const rec = recording(parts.decoder, 720);
    return { engine: Engine.assemble(spec, { ...parts, decoder: rec.decoder, detector }), calls: rec.calls };
  };

  test("a matching view: an ok reading carrying the score and the spec's threshold", async () => {
    const spec = withView(await sobel(boston, 990));
    const { engine: e, calls } = await engine(spec);
    const r = await e.read(START, source);
    expect(ReadingV1.parse(r)).toMatchObject({
      status: "ok",
      value: 0,
      view: { kind: "sobel_orientation_v1", score: 1000, threshold: 990 },
    });
    // Five single-segment luma decodes, then the window's one detection decode.
    expect(calls.map((c) => [c.plan.pixelFormat, c.sqs.length])).toEqual([
      ...Array(5).fill(["luma", 1]),
      ["bgr24", 36],
    ]);
  });

  test("another view: a view_mismatch reading, and detection never runs", async () => {
    const spec = withView(await sobel(elsewhere));
    const { engine: e, calls } = await engine(spec);
    const r = await e.read(START, source);
    expect(r).toMatchObject({
      status: "view_mismatch",
      view: {
        kind: "sobel_orientation_v1",
        score: frameScore(boston, elsewhere, edgedCells(elsewhere)),
        threshold: 700,
      },
    });
    expect(r.segments.length).toBe(36);
    expect(calls.every((c) => c.plan.pixelFormat === "luma")).toBe(true);
  });

  test("a malformed blob (a mask pinned as the reference) is refused before any read", async () => {
    const view = { ...(await sobel(boston)), reference: (await sobel(elsewhere)).mask };
    const created = Engine.create(withView(view), { modelsDir: MODELS, blobsDir: blobs });
    await expect(created).rejects.toThrow(EngineRefusal);
    await expect(created).rejects.toThrow(/not a sobel_orientation_v1 reference/);
  });
});

describe("identity and aim", () => {
  // Synthetic 1280x720 pictures: a street-like scene, the same scene moved 64 px (8 grid pixels) and 160 px (beyond
  // the aim's search), and diagonal stripes (another view). A window of five segments: each is sampled once.
  const [W, H] = [1280, 720];
  const P = scene(7);
  const moved = translate({ luma: P, width: W, height: H }, 64, 0);
  const jumped = translate({ luma: P, width: W, height: H }, 160, 0);
  const diagonal = new Uint8Array(W * H).map((_, i) => (((i % W) + Math.floor(i / W)) % 320 < 160 ? 16 : 235));
  const window = INDEX.slice(0, 5).map(fetched);
  const tolerance = { maxShift: 2, maxScale: 30, maxRoll: 10 };
  const aimOf = async (picture: Uint8Array): Promise<AimView> => ({
    kind: "edge_alignment_v1",
    reference: await storeBlob(
      blobs,
      encodeAimReference([buildAppearance([edgeMap(picture, W, H)], new Array(CELLS).fill(true))]),
    ),
    ...tolerance,
  });
  /** A decoder serving `pictures` as the first frames of the window's segments, in order, recording its calls. */
  const serving = (pictures: Uint8Array[]) => {
    const calls: number[][] = [];
    const d: Decoder = {
      async *frames(segments, plan) {
        calls.push(segments.map((s) => s.sq));
        expect(plan.pixelFormat).toBe("luma");
        yield { index: 0, pixels: pictures[segments[0]!.sq - INDEX[0]!.sq]! };
      },
    };
    return { decoder: d, calls };
  };
  const run = async (identity: Uint8Array, aimReference: Uint8Array, pictures: Uint8Array[]) => {
    const check = await IdentityAndAim.load(
      { identity: await sobel(features(identity, W, H)), aim: await aimOf(aimReference) },
      rung,
      blobs,
    );
    const { decoder: d, calls } = serving(pictures);
    const outcome = await check.check(window, d, soon());
    // One decode of the five pictures serves both checks.
    expect(calls).toEqual([[500], [501], [502], [503], [504]]);
    return outcome;
  };
  const identity = (score: number) => ({ kind: "sobel_orientation_v1" as const, score, threshold: 700 });
  const aligned = {
    kind: "edge_alignment_v1" as const,
    measured: true as const,
    tx: 0,
    ty: 0,
    scale: 0,
    roll: 0,
    ...tolerance,
  };

  test("both pass: the same scene as both references", async () => {
    expect(await run(P, P, [P, P, P, P, P])).toEqual({
      identity: identity(1000),
      identityMatches: true,
      aim: aligned,
      aimMatches: true,
    });
  });

  test("identity fails, aim passes: the aim is still measured", async () => {
    const d = features(diagonal, W, H);
    const score = windowScore(Array(5).fill(features(P, W, H)), d, edgedCells(d)).score;
    expect(score).toBeLessThan(700);
    expect(await run(diagonal, P, [P, P, P, P, P])).toEqual({
      identity: identity(score),
      identityMatches: false,
      aim: aligned,
      aimMatches: true,
    });
  });

  test("identity passes, aim fails: moved beyond the tolerance", async () => {
    expect(await run(moved, P, [moved, moved, moved, moved, moved])).toEqual({
      identity: identity(1000),
      identityMatches: true,
      aim: { ...aligned, tx: 8 },
      aimMatches: false,
    });
  });

  test("identity passes, aim fails: unmeasured (two frames jumped beyond the search)", async () => {
    expect(await run(P, P, [P, P, P, jumped, jumped])).toEqual({
      identity: identity(1000),
      identityMatches: true,
      aim: { kind: "edge_alignment_v1" as const, measured: false as const, ...tolerance },
      aimMatches: false,
    });
  });

  test("an aim blob or tolerance edge_alignment_v1 may not pin is refused before any read (exit 78)", async () => {
    const view = { identity: await sobel(features(P, W, H)), aim: await aimOf(P) };
    // The identity's mask pinned as the aim reference.
    const wrong = IdentityAndAim.load({ ...view, aim: { ...view.aim, reference: view.identity.mask } }, rung, blobs);
    await expect(wrong).rejects.toThrow(ViewBlobError);
    await expect(wrong).rejects.toThrow(EngineRefusal);
    await expect(wrong).rejects.toThrow(/not an edge_alignment_v1 reference/);
    await expect(IdentityAndAim.load({ ...view, aim: { ...view.aim, maxShift: 7 } }, rung, blobs)).rejects.toThrow(
      /maxShift must be 0\.\.6, not 7/,
    );
  });
});
