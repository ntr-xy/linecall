// greedy_iou_v2: shared vehicle identity (architecture §12, "Model and tracker"). A track born overlapping a live or
// recently lost track joins its vehicle; a vehicle has one side and one counted flag. Synthetic scenarios here have
// the shape of the Tokyo window 1 failures, in exact frame units: line y = 7600 from x 2500 to 8000, band ±60,
// iouMin 0.2, maxAge 4, contain 0.8. test/tracker-dumps.test.ts replays the real cases from the detection dumps.

import { describe, expect, test } from "bun:test";
import { decodeSpec, type Spec } from "@parallax/core";
import { join } from "node:path";
import { LineCrossing } from "../src/line-crossing";
import type { Detection, FrameClock } from "../src/pipeline";

const { spec } = decodeSpec(
  await Bun.file(
    join(import.meta.dir, "../../../specs/59087726df9770ef2ddc324782b28edc11d90da0502eee3d7a0df561800956d9.json"),
  ).bytes(),
);
type Metric = Extract<Spec["metric"], { kind: "line_crossing" }>;
const base = spec.metric as Metric;
const v1: Metric = { ...base, tracker: { kind: "greedy_iou_v1", iouMin: 200, maxAgeSamples: 4 } };
const v2: Metric = { ...base, tracker: { kind: "greedy_iou_v2", iouMin: 200, maxAgeSamples: 4, contain: 800 } };
const clock: FrameClock = { offsetMs: 0, fps: 30, lengthMs: 60_000 };

const det = (x1: number, y1: number, x2: number, y2: number, cls = 7): Detection => ({ box: [x1, y1, x2, y2], cls });
const run = (metric: Metric, steps: Detection[][]) => {
  const m = new LineCrossing(metric, { w: 1280, h: 720 }, clock);
  steps.forEach((detections, step) => m.observe({ step, frame: step * 3, detections }));
  return m.finish().metric.events.map(({ track, dir }) => ({ track, dir }));
};

describe("w1 flatbed (1.68 s): a vehicle re-boxed next to the line keeps its direction", () => {
  // A downward truck (track 1, above the line). At step 2 a fragment box takes over track 1 and the whole-truck box,
  // its bottom on the line, is unmatched and starts track 2. Track 2 then dips below the band and its box edge jumps
  // back above it.
  const steps = [
    [det(5000, 7100, 5400, 7450)],
    [det(5000, 7150, 5400, 7500)],
    [det(5000, 7200, 5400, 7520), det(5000, 7000, 5400, 7600)],
    [det(5000, 7250, 5400, 7570), det(5000, 7170, 5400, 7770)],
    [det(5000, 6940, 5400, 7440)],
  ];
  test("v1 counts the history-less track upward (the wrong direction)", () => {
    expect(run(v1, steps)).toEqual([{ track: 2, dir: -1 }]);
  });
  test("v2: the new track joins the truck, which is above and not counted: one count, downward", () => {
    expect(run(v2, steps)).toEqual([{ track: 2, dir: 1 }]);
  });
});

describe("w1 box truck (40.64 s, 640x320): a duplicate whole-vehicle box does not count again", () => {
  // Track 1 crosses downward and counts at step 2. From step 3 the detector boxes the cab separately (it keeps
  // track 1) and the whole truck, whose bottom is above the band, starts a track that creeps over the line.
  const cab = (y2: number) => det(5300, y2 - 730, 5600, y2);
  const steps = [
    [det(5250, 6400, 5600, 7450)],
    [det(5250, 6600, 5600, 7650)],
    [det(5250, 6900, 5600, 7940)],
    [cab(7940), det(5000, 6590, 5600, 7520)],
    [cab(7950), det(5000, 6620, 5600, 7600)],
    [cab(7960), det(5000, 6650, 5600, 7680)],
  ];
  test("v1 counts the truck twice", () => {
    expect(run(v1, steps)).toEqual([
      { track: 1, dir: 1 },
      { track: 2, dir: 1 },
    ]);
  });
  test("v2: the duplicate joins the counted truck and never counts", () => {
    expect(run(v2, steps)).toEqual([{ track: 1, dir: 1 }]);
  });
});

describe("a long vehicle boxed twice at once counts once", () => {
  // A bus: its whole box (track 1) and a box on its front (track 2, born overlapping it) both approach the line;
  // the front box's bottom is lower, so it crosses first. v1 counts the bus twice.
  const bus = (y2: number) => det(4000, y2 - 1500, 5000, y2, 5);
  const front = (y2: number) => det(4000, y2 - 600, 5000, y2, 2);
  // The front box's bottom is 140 units below the bus box's (both boxes on one vehicle, ~2% of frame height apart).
  const steps = [
    [bus(7000)],
    [bus(7100), front(7240)],
    [bus(7250), front(7390)],
    [bus(7400), front(7540)],
    [bus(7550), front(7690)],
    [bus(7700), front(7840)],
    [bus(7850)],
  ];
  test("v1: twice", () => {
    expect(run(v1, steps)).toEqual([
      { track: 2, dir: 1 },
      { track: 1, dir: 1 },
    ]);
  });
  test("v2: once, by whichever of its tracks crosses first", () => {
    expect(run(v2, steps)).toEqual([{ track: 2, dir: 1 }]);
  });
});

describe("occlusion emergence", () => {
  const bus = (y2: number) => det(4000, y2 - 1500, 5000, y2, 5);
  test("a vehicle emerging clear of the other's box counts separately", () => {
    // The car appears beside the bus, overlapping it by less than iouMin and contain.
    const car = (y2: number) => det(4800, y2 - 400, 5200, y2, 2);
    const steps = [
      [bus(7000)],
      [bus(7100)],
      [bus(7200), car(7150)],
      [bus(7400), car(7300)],
      [bus(7700), car(7450)],
      [bus(7900), car(7600)],
      [bus(8100), car(7750)],
    ];
    for (const metric of [v1, v2])
      expect(run(metric, steps)).toEqual([
        { track: 1, dir: 1 },
        { track: 2, dir: 1 },
      ]);
  });
  test("accepted failure: a vehicle emerging inside the other's box joins it and is not counted", () => {
    // The car appears inside the bus's box (containment ≥ contain): v2 takes it for part of the bus.
    const car = (y2: number) => det(4300, y2 - 400, 4700, y2, 2);
    const steps = [
      [bus(7000)],
      [bus(7100)],
      [bus(7200), car(7150)],
      [bus(7400), car(7300)],
      [bus(7700), car(7450)],
      [bus(7900), car(7600)],
      [bus(8100), car(7750)],
    ];
    expect(run(v1, steps).length).toBe(2);
    expect(run(v2, steps)).toEqual([{ track: 1, dir: 1 }]);
  });
});

describe("what a birth may inherit from", () => {
  // Track 1 crosses downward and counts at step 1. A smaller box then appears inside its last box (containment, IoU
  // below iouMin, so it starts a track rather than matching) below the line, then moves above it.
  const crossing = [[det(4500, 6200, 5500, 7400)], [det(4500, 6500, 5500, 7700)]];
  const child = (x1: number) => [det(x1, 7300, x1 + 100, 7700), det(x1, 7050, x1 + 100, 7450)];

  test("a track lost for up to maxAgeSamples is still a parent; one lost longer is not", () => {
    // Inside track 1's last box (containment 1.0, IoU 0.04): inheriting 'counted' silences the child's upward move.
    const lost = (gap: number) => [
      ...crossing,
      ...Array.from({ length: gap }, () => [] as Detection[]),
      [det(4800, 7300, 4900, 7700)],
      [det(4800, 7050, 4900, 7450)],
    ];
    expect(run(v2, lost(3))).toEqual([{ track: 1, dir: 1 }]);
    expect(run(v2, lost(4))).toEqual([
      { track: 1, dir: 1 },
      { track: 2, dir: -1 },
    ]);
  });

  test("containment of exactly contain qualifies, one unit less does not", () => {
    // Track 1's box at step 1 spans x 4500..5500; a 100-wide child starting at x 5420 has 80/100 inside.
    const steps = (x1: number) => {
      const [a, b] = child(x1);
      return [...crossing, [det(4500, 6550, 5500, 7750), a!], [det(4500, 6600, 5500, 7800), b!]];
    };
    expect(run(v2, steps(5420))).toEqual([{ track: 1, dir: 1 }]);
    expect(run(v2, steps(5421))).toEqual([
      { track: 1, dir: 1 },
      { track: 2, dir: -1 },
    ]);
    // v1 never inherits.
    expect(run(v1, steps(5420)).length).toBe(2);
  });
});
