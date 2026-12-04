import { expect, test } from "bun:test";
import { containedAbove, iouAbove, iouAtLeast, viewport, type Box } from "../src/geometry";
import { LineCrossing } from "../src/line-crossing";
import { suppress } from "../src/yolox";
import type { Detection, FrameClock } from "../src/pipeline";
import { decodeSpec } from "@parallax/core";
import { join } from "node:path";

const { spec } = decodeSpec(
  await Bun.file(
    join(import.meta.dir, "../../../specs/59087726df9770ef2ddc324782b28edc11d90da0502eee3d7a0df561800956d9.json"),
  ).bytes(),
);
if (spec.metric.kind !== "line_crossing") throw new Error("tokyo spec is line_crossing");
const metric = spec.metric; // line y = 7600 from x 2500 to 8000, band 60 (of frame height), iouMin 200, maxAge 4
const FRAME = { w: 1280, h: 720 };

/** A 400x300-unit car whose bottom edge is at `bottom`. */
const car = (bottom: number, x = 5000, cls = 2): Detection => ({ box: [x, bottom - 300, x + 400, bottom], cls });

/** Feed one detection list per sampled frame (every 3rd source frame). */
function count(perStep: Detection[][], clock: FrameClock) {
  const m = new LineCrossing(metric, FRAME, clock);
  perStep.forEach((detections, step) => m.observe({ step, frame: step * 3, detections }));
  return m.finish();
}

const clock: FrameClock = { offsetMs: 0, fps: 30, lengthMs: 60_000 };

test("a vehicle driving down across the line counts once, timed at the interpolated zero crossing", () => {
  // The bottom edge (the anchor) passes the line at 7600 between steps 2 (7550) and 3 (7650).
  const bottoms = [7350, 7450, 7550, 7650, 7750, 7850];
  const r = count(
    bottoms.map((b) => [car(b)]),
    clock,
  );
  expect(r.value).toBe(1);
  // Zero crossing halfway between step 2 (frame 6) and step 3 (frame 9): frame 7.5 = 250 ms.
  expect(r.metric.events).toEqual([{ tMs: 250, track: 1, dir: 1, cls: 2 }]);
});

test("an anchor exactly on the line is the zero crossing, at that frame", () => {
  // Step 2 (frame 6) lands exactly on y = 7600; the next sign change (step 3, frame 9) must not re-time it.
  const r = count(
    [7350, 7450, 7600, 7700, 7800].map((b) => [car(b)]),
    clock,
  );
  expect(r.metric.events).toEqual([{ tMs: 200, track: 1, dir: 1, cls: 2 }]);
});

test("upward crossings count with dir −1; jitter inside the band never counts", () => {
  const up = count(
    [7850, 7750, 7650, 7550, 7450].map((b) => [car(b)]),
    clock,
  );
  expect(up.metric.events.map((e) => e.dir)).toEqual([-1]);
  // ±0.006 of frame height = ±60 units: 7560..7640 is inside the band.
  const jitter = count(
    [7570, 7630, 7570, 7630, 7590, 7610].map((b) => [car(b)]),
    clock,
  );
  expect(jitter.value).toBe(0);
  // Born inside the band, then leaves it: no known side before, so no count.
  const born = count(
    [7600, 7650, 7700, 7800].map((b) => [car(b)]),
    clock,
  );
  expect(born.value).toBe(0);
});

test("a crossing outside the line's extent does not count", () => {
  const r = count(
    [7450, 7550, 7650, 7750].map((b) => [car(b, 8500)]),
    clock,
  );
  expect(r.value).toBe(0);
});

test("only crossings timed in [start, end) count; preroll tracks still give boundary vehicles history", () => {
  const bottoms = [7350, 7450, 7550, 7650, 7750];
  // Window starts 250 ms into the capture: the crossing at capture frame 7.5 (250 ms) is at tMs 0 and counts.
  expect(
    count(
      bottoms.map((b) => [car(b)]),
      { ...clock, offsetMs: -250 },
    ).metric.events[0]!.tMs,
  ).toBe(0);
  // One ms later it is before the window.
  expect(
    count(
      bottoms.map((b) => [car(b)]),
      { ...clock, offsetMs: -251 },
    ).value,
  ).toBe(0);
  // And at the end: tMs must be < lengthMs.
  expect(
    count(
      bottoms.map((b) => [car(b)]),
      { ...clock, lengthMs: 251 },
    ).value,
  ).toBe(1);
  expect(
    count(
      bottoms.map((b) => [car(b)]),
      { ...clock, lengthMs: 250 },
    ).value,
  ).toBe(0);
});

test("tracks match by IoU and expire after maxAgeSamples unseen steps", () => {
  const steps: Detection[][] = [[car(7450)], [car(7500)], [], [], [], [], [], [car(7700)]];
  // Gap of 6 steps > maxAge 4: the car is a new track below the line, so nothing counts.
  expect(count(steps, clock).value).toBe(0);
  const short: Detection[][] = [[car(7450)], [car(7500)], [], [], [car(7700)]];
  // Gap of 3 steps: same track. Its boxes (bottom 7500 vs 7700) still overlap with IoU ≥ 0.2.
  const r = count(short, clock);
  expect(r.metric.events).toEqual([{ tMs: expect.any(Number), track: 1, dir: 1, cls: 2 }]);
});

test("two vehicles: events ordered by (tMs, track)", () => {
  const a = [7350, 7450, 7550, 7650, 7750];
  const b = [7850, 7750, 7650, 7550, 7450];
  const r = count(
    a.map((y, i) => [car(y, 3000), car(b[i]!, 6000)]),
    clock,
  );
  expect(r.metric.events.map((e) => [e.tMs, e.track, e.dir])).toEqual([
    [250, 1, 1],
    [250, 2, -1],
  ]);
});

test("box overlap rules are exact integer comparisons", () => {
  const a: Box = [0, 0, 100, 100];
  const half: Box = [50, 0, 150, 100]; // IoU = 5000 / 15000 = 1/3
  expect(iouAtLeast(a, half, 333)).toBe(true);
  expect(iouAtLeast(a, half, 334)).toBe(false);
  expect(iouAbove(a, half, 333)).toBe(true);
  const inner: Box = [10, 10, 60, 90]; // fully inside: IoU 0.4, containment 1
  expect(iouAbove(a, inner, 500)).toBe(false);
  expect(containedAbove(a, inner, 800)).toBe(true);
  expect(containedAbove(a, [80, 0, 180, 100], 200)).toBe(false); // exactly 0.2 of the smaller box: not above
});

test("viewport: the Tokyo ROI crop, scaled to fit 640x640", () => {
  expect(viewport(spec)).toEqual({
    frame: { w: 1280, h: 720 },
    crop: { x: 294, y: 360, w: 755, h: 346 },
    scaled: { w: 640, h: 293 },
    input: { w: 640, h: 640 },
  });
});

// Boundaries the golden windows only exercise by accident. Each is pinned exactly.

test("equal IoU to two tracks: the lower track id wins", () => {
  // Two identical tracks; the next detection overlaps both equally (IoU 0.2) and then crosses.
  const r = count([[car(7450), car(7450)], [car(7650)], [car(7750)]], clock);
  expect(r.metric.events.map((e) => e.track)).toEqual([1]);
});

test("a detection goes to the track it overlaps most, whatever the ids", () => {
  // Track 1 at x 5000, track 2 at x 5150; the detection at x 5150 overlaps track 2 (IoU 0.5) more than 1 (0.26).
  const r = count([[car(7450, 5000), car(7450, 5150)], [car(7550, 5150)], [car(7700, 5150)]], clock);
  expect(r.metric.events.map((e) => e.track)).toEqual([2]);
});

test("an anchor exactly at the band's edge is inside the band", () => {
  // Band ±60: 7660 is exactly on its lower edge, so the side stays unknown and nothing counts.
  expect(count([[car(7450)], [car(7550)], [car(7660)]], clock).value).toBe(0);
  expect(count([[car(7450)], [car(7550)], [car(7661)]], clock).value).toBe(1);
});

test("the line segment includes its endpoints", () => {
  // Anchors at x = 2500 and x = 8000 exactly (box centre); one unit beyond each end does not count.
  const across = (x1: number) =>
    count(
      [7450, 7550, 7650, 7750].map((b) => [car(b, x1)]),
      clock,
    ).value;
  expect(across(2300)).toBe(1);
  expect(across(7800)).toBe(1);
  expect(across(2299)).toBe(0);
  expect(across(7801)).toBe(0);
});

test("a track survives exactly maxAgeSamples unseen steps", () => {
  // Last seen at step 1; at step 5 it is 4 steps old (kept), at step 6 it is 5 (dropped).
  expect(count([[car(7450)], [car(7500)], [], [], [], [car(7700)]], clock).value).toBe(1);
  expect(count([[car(7450)], [car(7500)], [], [], [], [], [car(7700)]], clock).value).toBe(0);
});

test("event times floor toward −∞, so a crossing 1/3 ms before the window is outside it", () => {
  // Zero crossing at frame 6 + 3 · 70/150 = 7.4, i.e. 246⅔ ms into the capture.
  const steps = [7350, 7450, 7530, 7680, 7780].map((b) => [car(b)]);
  expect(count(steps, { ...clock, offsetMs: -246 }).metric.events[0]!.tMs).toBe(0); // +⅔ ms
  expect(count(steps, { ...clock, offsetMs: -247 }).value).toBe(0); // −⅓ ms
});

test("NMS keeps the higher score of two overlapping boxes, whatever their order", () => {
  const low = { score: 0.5, det: { box: [0, 0, 100, 100] as Box, cls: 2 } };
  const high = { score: 0.9, det: { box: [10, 0, 110, 100] as Box, cls: 7 } };
  expect(suppress([low, high], 500, 800)).toEqual([high.det]);
  expect(suppress([high, low], 500, 800)).toEqual([high.det]);
  // IoU exactly 0.5 is not above nms 500: both kept.
  const half = { score: 0.4, det: { box: [10, 0, 110, 50] as Box, cls: 2 } };
  expect(suppress([high, half], 500, 1000)).toEqual([high.det, half.det]);
});

test("iouAbove is strict, iouAtLeast is not", () => {
  const a: Box = [0, 0, 100, 100];
  const b: Box = [0, 0, 100, 50]; // IoU exactly 0.5
  expect(iouAbove(a, b, 500)).toBe(false);
  expect(iouAtLeast(a, b, 500)).toBe(true);
  expect(iouAbove(a, b, 499)).toBe(true);
});
