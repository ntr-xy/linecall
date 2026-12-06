// One run's calibration of every target camera from windows already read (calibrateCameras), on synthetic street
// scenes: each window checked against its declaration, the leave-one-window-out wiring of both checks, which negatives
// count (required only; an other camera that is this camera under another id reported only), the positives those in
// the operating hours (one outside them reported only), an obstructed window a required negative of both checks, and
// the final calibration kept only for a camera whose two checks both pass. Small policies keep it quick; the declared ones are
// the protocol file's (view-calibration-protocol.test.ts).

import { describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { aim } from "../src/edge-alignment";
import { features, windowScore } from "../src/sobel-orientation";
import {
  AIM_TOLERANCE,
  aimMask,
  aimReference,
  appearanceOf,
  leaveOneOut,
  midpoint,
  overlayCells,
  sunElevation,
  translate,
  calibrate,
} from "../src/view-calibration";
import { calibrateCameras, viewOf } from "../src/view-calibration-camera";
import { IdentityAndAim, storeBlob } from "../src/view";
import type { CalibrationWindow } from "../src/view-calibration-input";
import {
  checkPolicies,
  ManifestRefusal,
  OBSTRUCTED,
  operatingHours,
  OTHER_CAMERAS,
  type OtherCamera,
  type Plan,
  type Positive,
  type Target,
} from "../src/view-calibration-protocol";
import { edgeMap } from "../src/edge-alignment";
import { scene, SCENE_H as H, SCENE_W as W } from "./support/scene";

const TOKYO = "ErHJBXTmm2Q";
const JACKSON = "3MUS7A8OTXo";
const five = (p: Uint8Array) => [p, p, p, p, p];
const A = scene(1);
const B = scene(2);
/** Camera A moved by 24 px (3 grid pixels): its identity is unchanged, its aim is outside the tolerance (2). */
const A_MOVED = translate({ luma: A, width: W, height: H }, 24, 0);

const target = (name: string, video: string, lat: number, lon: number): Target => ({
  name,
  video,
  zone: "Z",
  utcOffsetMinutes: 0,
  location: { lat, lon },
  overlays: [{ x: 0, y: 0, w: 24, h: 20, what: "panel" }],
  operating: "day",
  positives: [],
});
/** The service period, and the templates' window. */
const SERVICE = { from: "2026-12-03", through: "2026-12-15" };
const WINDOW = { prerollS: 5, lengthS: 60, postrollS: 5 };
const OBSTRUCTION = {
  criterion: "the roadway at the counting line is not visible",
  observed: "lens covered",
  judged: "by a test",
  evidence: { file: "evidence/x.jpg", sha256: "e".repeat(64) },
};
const positive = (video: string, start: string, pictures: Uint8Array[], obstructed?: typeof OBSTRUCTION) => {
  const declared: Positive = {
    start,
    capture: "C@95+calib",
    required: "always",
    ...(obstructed ? { obstructed } : {}),
  };
  const startMs = Date.parse(start);
  const input: CalibrationWindow = {
    label: `${video} ${start} C@95+calib`,
    path: `/x/${video}/${start}/C@95+calib`,
    real: `/x/${video}/${start}/C@95+calib`,
    video,
    span: { startMs, endMs: startMs + 20_000 },
    sha256: null,
    sqs: [1, 2, 3, 4],
    sampled: [1, 1, 2, 3, 4],
    partial: null,
    pictures,
  };
  return { declared, input };
};
const loose = (video: string, pictures: Uint8Array[], sameCameraAs?: string) => {
  const sha256 = "f".repeat(64);
  const declared: OtherCamera = { video, loose: true, sha256, note: "", ...(sameCameraAs ? { sameCameraAs } : {}) };
  const input: CalibrationWindow = {
    label: `${video} (loose)`,
    path: `/x/${video}.ts`,
    real: `/x/${video}.ts`,
    video,
    span: null,
    sha256,
    sqs: [0],
    sampled: [0, 0, 0, 0, 0],
    partial: null,
    pictures,
  };
  return { declared, input };
};

/**
 * Both cameras operate by day. Tokyo (camera A): three day windows of A, a day window of A moved 24 px, and a night
 * window of A (outside its hours). Jackson (camera B): two day windows of B and an obstructed day window (black).
 * Other cameras: scene 3, and B again as `DoUOrTJbIu4`, Jackson under another id.
 */
const plan = (obstructedPictures = five(new Uint8Array(W * H))): Plan<CalibrationWindow> => ({
  targets: [
    {
      target: target("Tokyo", TOKYO, 35.694, 139.703),
      positives: [
        positive(TOKYO, "2026-12-04T03:00:00.000Z", five(A)),
        positive(TOKYO, "2026-12-04T05:00:00.000Z", five(A_MOVED)),
        positive(TOKYO, "2026-12-04T13:30:00.000Z", five(A)),
        positive(TOKYO, "2026-12-04T04:00:00.000Z", five(A)),
        positive(TOKYO, "2026-12-04T06:00:00.000Z", five(A)),
      ],
    },
    {
      target: target("Jackson", JACKSON, 43.4799, -110.7624),
      positives: [
        positive(JACKSON, "2026-12-04T18:00:00.000Z", five(B)),
        positive(JACKSON, "2026-12-04T19:30:00.000Z", obstructedPictures, OBSTRUCTION),
        positive(JACKSON, "2026-12-04T20:30:00.000Z", five(B)),
      ],
    },
  ],
  others: [loose("dMufmNEwXRc", five(scene(3))), loose("DoUOrTJbIu4", five(B), JACKSON)],
});

/**
 * Both checks require the other cameras and the obstructed windows; identity the black picture, aim the 64 px shift
 * right; both report 16 px.
 */
const POLICIES = checkPolicies({
  identity: { required: [OTHER_CAMERAS, OBSTRUCTED, "black"], reported: ["shift 16 px right"] },
  aim: { required: [OTHER_CAMERAS, OBSTRUCTED, "shift 64 px right"], reported: ["shift 16 px right"] },
});
/** Each camera's operating hours (Tokyo's day hours are UTC 22-6, Jackson's 15-22). */
const calibrated = (p: Plan<CalibrationWindow>) =>
  calibrateCameras(
    p,
    POLICIES,
    new Map(p.targets.map(({ target }) => [target.video, operatingHours(target, SERVICE, WINDOW)])),
    W,
    H,
  );

describe("calibrateCameras", () => {
  const { cameras, finals } = calibrated(plan());
  const [tokyo, jackson] = cameras;
  // Jackson alone, its obstructed window showing the camera clearly (B).
  const [clear] = calibrated({ targets: [plan(five(B)).targets[1]!], others: plan().others }).cameras;

  test("each window's leave-one-out results are against the other windows only, for both checks", () => {
    const p = plan().targets[0]!;
    // The positives: the windows in the operating hours (UTC 22-6 for Tokyo by day), the night window left out.
    const pos = p.positives.map((x) => x.input).filter((w) => w.span!.startMs !== Date.parse("2026-12-04T13:30:00Z"));
    const excluded = overlayCells(p.target.overlays);
    const feats = pos.map((w) => w.pictures.map((q) => features(q, W, H)));
    const loo = leaveOneOut(feats, excluded);
    expect(tokyo!.positives.map((r) => r.identity.looScore)).toEqual(loo.map((l) => l.score));
    const final = calibrate(feats, excluded);
    // In-sample differs from leave-one-out for the moved window: the wiring is visible.
    expect(tokyo!.positives[1]!.identity.inSampleScore).toBe(windowScore(feats[1]!, final.reference, final.mask).score);
    expect(tokyo!.positives[1]!.identity.inSampleScore).not.toBe(loo[1]!.score);

    // Aim: every positive is in the operating group, so one map; the moved window, measured against the day map
    // without it, is 3 grid pixels off.
    expect(tokyo!.operating).toMatchObject({ group: "day", hours: [0, 1, 2, 3, 4, 5, 6, 22, 23] });
    expect(tokyo!.positives.map((r) => r.appearance)).toEqual(["day", "day", "day", "day"]);
    expect(tokyo!.positives.map((r) => r.aim.noSibling)).toEqual([false, false, false, false]);
    expect(tokyo!.aim.appearances).toEqual(["day"]);
    const windows = pos.map((w) => ({
      appearance: appearanceOf(sunElevation(35.694, 139.703, midpoint(w.span!))),
      maps: w.pictures.map((q) => edgeMap(q, W, H)),
    }));
    const ref = aimReference(windows, aimMask(p.target.overlays), 1);
    expect(tokyo!.positives[1]!.aim.result).toEqual(aim(pos[1]!.pictures, W, H, ref.reference));
    expect(tokyo!.positives[1]!.aim.result.fit).toEqual({ tx: 3, ty: 0, scalePermille: 0, rollPermille: 0 });
    expect(tokyo!.positives[0]!.aim.matches).toBe(true);
  });

  test("an other camera that is this camera under another id is reported for it and required for the others", () => {
    const doU = (c: typeof tokyo) => c!.identity.negatives.find((n) => n.name.startsWith("DoUOrTJbIu4"))!;
    expect([doU(tokyo).required, doU(jackson).required]).toEqual([true, false]);
    // It scores as its own camera, yet Jackson passes: it is not one of N.
    expect(doU(jackson).score).toBe(1000);
    expect(jackson!.identity.verdict.n).toBeLessThan(1000);
    expect(jackson!.identity.verdict.verdict).toBe("pass");
    expect(jackson!.aim.negatives.find((n) => n.name.startsWith("DoUOrTJbIu4"))!.required).toBe(false);
    // Each target's declared positives, in its hours or not, are required negatives of the other.
    expect(jackson!.identity.negatives.filter((n) => n.name.startsWith(TOKYO)).map((n) => n.required)).toEqual([
      true,
      true,
      true,
      true,
      true,
    ]);
  });

  test("a positive outside the operating hours is scored against the final calibration, reported, counted nowhere", () => {
    const night = plan().targets[0]!.positives[2]!.input;
    expect(tokyo!.positives.map((r) => r.window)).not.toContain(night.label);
    expect(tokyo!.outside.map((r) => [r.window, r.appearance])).toEqual([[night.label, "night"]]);
    const pos = plan()
      .targets[0]!.positives.map((x) => x.input)
      .filter((w) => w !== night && w.label !== night.label);
    const final = calibrate(
      pos.map((w) => w.pictures.map((q) => features(q, W, H))),
      overlayCells(plan().targets[0]!.target.overlays),
    );
    const feats = night.pictures.map((q) => features(q, W, H));
    expect(tokyo!.outside[0]!.identity).toEqual(windowScore(feats, final.reference, final.mask));
    // Not in P (the least of the four positives' leave-one-out scores) nor in availability (of the four).
    expect(tokyo!.identity.verdict.p).toBe(Math.min(...tokyo!.positives.map((r) => r.identity.looScore)));
    expect(tokyo!.aim.verdict.availability.of).toBe(4);
    expect(tokyo!.outside[0]!.aim.result.fit).toEqual({ tx: 0, ty: 0, scalePermille: 0, rollPermille: 0 });
  });

  test("transforms are of every declared positive: in the hours, outside them, obstructed", () => {
    const sources = (negatives: { name: string }[], transform: string) =>
      negatives.filter((n) => n.name.startsWith(`${transform}: `)).map((n) => n.name.slice(transform.length + 2));
    const declared = (i: number) => plan().targets[i]!.positives.map((p) => p.input.label);
    expect(sources(tokyo!.aim.negatives, "shift 64 px right")).toEqual(declared(0));
    expect(sources(tokyo!.identity.negatives, "shift 16 px right")).toEqual(declared(0));
    expect(sources(jackson!.aim.negatives, "shift 64 px right")).toEqual(declared(1));
    expect(declared(0).length).toBe(5);
  });

  test("an obstructed window is no positive but a required negative of both checks, and it must fail them", () => {
    expect(jackson!.positives.map((r) => r.window)).toEqual([
      `${JACKSON} 2026-12-04T18:00:00.000Z C@95+calib`,
      `${JACKSON} 2026-12-04T20:30:00.000Z C@95+calib`,
    ]);
    const label = `${JACKSON} 2026-12-04T19:30:00.000Z C@95+calib`;
    for (const negatives of [jackson!.identity.negatives, jackson!.aim.negatives])
      expect(negatives.filter((n) => n.kind === "obstructed").map((n) => [n.name, n.required])).toEqual([
        [label, true],
      ]);
    // An obstructed window that shows the camera clearly is rejected by neither check: both then fail the camera.
    expect(clear!.identity.verdict).toMatchObject({ verdict: "insufficient", n: 1000 });
    expect(clear!.identity.verdict.nFrom).toEqual([label]);
    expect(clear!.aim.verdict.failures.filter((f) => f.startsWith(`required negative ${label} matches`)).length).toBe(
      2,
    );
  });

  test("only required negatives count: a reported 16 px shift matches aim and scores high, yet does not count", () => {
    const shift = jackson!.identity.negatives.filter((n) => n.name.startsWith("shift 16 px right"));
    expect(shift.map((n) => n.required)).toEqual([false, false, false]);
    expect(Math.max(...shift.map((n) => n.score))).toBeGreaterThan(jackson!.identity.verdict.n);
    const required = jackson!.identity.negatives.filter((n) => n.required).map((n) => n.score);
    expect(jackson!.identity.verdict.n).toBe(Math.max(...required));
    const aimShift = jackson!.aim.negatives.filter((n) => n.name.startsWith("shift 16 px right"));
    expect(aimShift.some((n) => n.evaluations.some((e) => e.matches))).toBe(true);
    expect(jackson!.aim.verdict).toMatchObject({ verdict: "pass", failures: [] });
    expect(jackson!.identity.verdict.verdict).toBe("pass");
  });

  test("the final calibration is kept only for a camera whose two checks both pass", () => {
    // Tokyo: identity passes, aim fails on its moved positive (in its hours).
    expect(tokyo!.identity.verdict.verdict).toBe("pass");
    expect(tokyo!.aim.verdict.verdict).toBe("fail");
    expect([...finals.keys()]).toEqual([JACKSON]);
    const f = finals.get(JACKSON)!;
    expect(f.identity.threshold).toBe((jackson!.identity.verdict as { threshold: number }).threshold);
    expect(f.aim.length).toBe(jackson!.aim.appearances.length);
  });

  test("a passing camera's view pins its blobs by sha256, and the engine's check loads it", async () => {
    const f = finals.get(JACKSON)!;
    const { view, blobs } = viewOf(f);
    const dir = await mkdtemp(join(tmpdir(), "parallax-calib-view-"));
    const shas = await Promise.all(blobs.map((b) => storeBlob(dir, b)));
    expect(view).toEqual({
      identity: { kind: "sobel_orientation_v1", mask: shas[0]!, reference: shas[1]!, threshold: f.identity.threshold },
      aim: { kind: "edge_alignment_v1", reference: shas[2]!, ...AIM_TOLERANCE },
    });
    const rung = { width: W, height: H, fps: 30, codec: "avc1.4d401f" };
    expect(await IdentityAndAim.load(view, rung, dir)).toBeInstanceOf(IdentityAndAim);
  });
});

describe("calibrateCameras refuses windows that are not what they are declared to be", () => {
  const refused = (change: (p: Plan<CalibrationWindow>) => void, why: RegExp) => {
    const p = plan();
    change(p);
    expect(() => calibrated(p)).toThrow(ManifestRefusal);
    expect(() => calibrated(p)).toThrow(why);
  };

  test("a capture of another camera, as a positive or as another camera", () => {
    refused((p) => (p.targets[0]!.positives[0]!.input.video = JACKSON), /a capture of 3MUS7A8OTXo, not ErHJBXTmm2Q/);
    refused((p) => (p.others[0]!.input.video = "eSWxGOZLgCU"), /a capture of eSWxGOZLgCU, not dMufmNEwXRc/);
  });

  test("overlapping positives, or fewer than two in the operating hours and not obstructed", () => {
    refused((p) => {
      const t = p.targets[1]!.positives;
      t[1] = positive(JACKSON, "2026-12-04T18:00:10.000Z", five(B));
    }, /overlap: one window counts once/);
    const fewer = /Jackson has 1 positive window\(s\) in its operating hours \(day, UTC 15 16 17 18 19 20 21 22\)/;
    refused((p) => p.targets[1]!.positives.pop(), fewer);
    // Three declared, but one obstructed and one outside the hours (14:00Z, before sunrise): one positive.
    refused((p) => (p.targets[1]!.positives[2] = positive(JACKSON, "2026-12-04T14:00:00.000Z", five(B))), fewer);
    // A window crossing out of the hours (22:59:50 to 23:00:10Z) is not wholly within them.
    refused((p) => (p.targets[1]!.positives[2] = positive(JACKSON, "2026-12-04T22:59:50.000Z", five(B))), fewer);
  });
});
