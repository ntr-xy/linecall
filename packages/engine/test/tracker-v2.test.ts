// greedy_iou_v2: side-ambiguity joins (architecture §12 as amended in TRACKER-DECISIONS.md). A track born overlapping
// a live or recently lost track joins its vehicle only when its own position cannot separate it: its anchor is inside
// the band, or on the opposite side of the line from that track's known side. In exact frame units: line y = 7600
// from x 2500 to 8000, band ±60 (7540..7660), iouMin 0.2, maxAge 4, contain 0.8. test/replay.test.ts replays the real
// w1 cases from the detection dumps.

import { describe, expect, test } from "bun:test";
import type { Spec } from "@parallax/core";
import { join } from "node:path";
import { LineCrossing } from "../src/line-crossing";
import type { Detection, FrameClock } from "../src/pipeline";
import { goldenSpecs, loadGolden } from "./fixtures";

const { spec } = (await goldenSpecs(await loadGolden())).models.get("640x640")!;
type Metric = Extract<Spec["metric"], { kind: "line_crossing" }>;
const base = spec.metric as Metric;
const v1: Metric = { ...base, tracker: { kind: "greedy_iou_v1", iouMin: 200, maxAgeSamples: 4 } };
const v2: Metric = { ...base, tracker: { kind: "greedy_iou_v2", iouMin: 200, maxAgeSamples: 4, contain: 800 } };
const clock: FrameClock = { offsetMs: 0, fps: 30, lengthMs: 60_000 };

const det = (x1: number, y1: number, x2: number, y2: number, cls = 7): Detection => ({ box: [x1, y1, x2, y2], cls });
const metricOf = (metric: Metric, steps: Detection[][]) => {
  const m = new LineCrossing(metric, { w: 1280, h: 720 }, clock);
  steps.forEach((detections, step) => m.observe({ step, frame: step * 3, detections }));
  return m;
};
const run = (metric: Metric, steps: Detection[][]) =>
  metricOf(metric, steps)
    .finish()
    .metric.events.map(({ track, dir }) => ({ track, dir }));
const joins = (steps: Detection[][]) => metricOf(v2, steps).joinCensus();

describe("clause 1: a birth inside the band joins", () => {
  // The w1 flatbed (1.68 s): a downward truck (track 1, above the line). At step 2 a fragment box takes over track 1
  // and the whole-truck box, its bottom on the line (inside the band), is unmatched and starts track 2. Track 2 then
  // dips below the band and its box edge jumps back above it.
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
  test("v2: the band birth joins the truck (above, not counted): one count, downward", () => {
    expect(run(v2, steps)).toEqual([{ track: 2, dir: 1 }]);
    expect(joins(steps)).toEqual([expect.stringMatching(/^join band t=200ms track 2 -> 1 distance 0$/)]);
  });
});

describe("clause 2: a birth on the opposite side of the line from the overlapped track's side joins", () => {
  // The w1 box truck (40.61 s): track 1 crosses downward and counts at step 2 (side +1). The detector then boxes the
  // cab separately (it keeps track 1) and the whole truck, whose bottom is above the band (side −1, opposite), starts
  // a track that creeps over the line.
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
    expect(joins(steps)).toEqual([expect.stringMatching(/^join opposite_side .* track 2 -> 1 /)]);
  });
});

describe("clause 3: a birth on the same side as the vehicle stays separate", () => {
  test("a queued car behind another, far above the line, is its own vehicle (the shared-identity misses)", () => {
    // Car A (track 1) ahead; car B born behind it, overlapping A's last box (IoU 0.45), both above the line.
    const car = (y2: number) => det(5000, y2 - 400, 5400, y2, 2);
    const steps = [
      [car(7300)],
      [car(7400), car(7150)],
      [car(7600), car(7250)],
      [car(7850), car(7350)],
      [car(8150), car(7450)],
      [car(7550)],
      [car(7650)],
      [car(7720)],
    ];
    expect(run(v2, steps)).toEqual([
      { track: 1, dir: 1 },
      { track: 2, dir: 1 },
    ]);
    expect(joins(steps)).toEqual([]);
  });
  test("a vehicle emerging from behind another on the same side counts separately", () => {
    const bus = (y2: number) => det(4000, y2 - 1500, 5000, y2, 5);
    const car = (y2: number) => det(4300, y2 - 400, 4700, y2, 2); // inside the bus's box: containment ≥ contain
    const steps = [
      [bus(7000)],
      [bus(7100)],
      [bus(7200), car(7150)],
      [bus(7400), car(7300)],
      [bus(7700), car(7450)],
      [bus(7900), car(7600)],
      [bus(8100), car(7750)],
    ];
    expect(run(v2, steps)).toEqual([
      { track: 1, dir: 1 },
      { track: 2, dir: 1 },
    ]);
  });
});

describe("clause 4: a vehicle of unknown side takes no birth outside the band", () => {
  test("the parent has only been seen inside the band", () => {
    // Track 1 is born and stays inside the band (side unknown). A box overlapping it appears below the band.
    const steps = [
      [det(5000, 7200, 5400, 7600)],
      [det(5000, 7220, 5400, 7620), det(5000, 7300, 5400, 7700)],
      [det(5000, 7240, 5400, 7640), det(5000, 7100, 5400, 7500)],
    ];
    // Track 1 matched the band box; the outside birth (track 2) is separate: it goes below -> above and counts up.
    expect(joins(steps)).toEqual([]);
    expect(run(v2, steps)).toEqual([{ track: 2, dir: -1 }]);
  });
});

describe("a track's side is its own; the vehicle shares only its counted flag", () => {
  // Review probe A (a0c24e4 counted it up). Track 1 sits just above the band inside the segment, creeping down. A wide
  // box overlapping it is born below the band with its anchor beyond the segment's end (x 8200 > 8000): it joins
  // (opposite side), but its side is its own, so the parent, which never leaves its side, does not count.
  const parent = (y2: number) => det(7700, y2 - 600, 8100, y2);
  const wide = det(7700, 6900, 8700, 7750);
  const steps = [[parent(7400)], [parent(7420)], [parent(7440), wide], [parent(7450), wide], [parent(7460), wide]];
  test("a child seen across the line outside the segment does not make its parent count", () => {
    expect(joins(steps)).toEqual([expect.stringMatching(/^join opposite_side t=200ms track 2 -> 1 /)]);
    expect(run(v2, steps)).toEqual([]);
    expect(run(v1, steps)).toEqual([]);
    expect(metricOf(v2, steps).countCensus()).toEqual({ crossed: 0, inherited: 0 });
  });
  test("the count census: own crossings, and crossings from a side inherited at a join", () => {
    // Clause 1's flatbed: the band birth (track 2) starts with the truck's side and counts on its first exit.
    const flatbed = [
      [det(5000, 7100, 5400, 7450)],
      [det(5000, 7150, 5400, 7500)],
      [det(5000, 7200, 5400, 7520), det(5000, 7000, 5400, 7600)],
      [det(5000, 7250, 5400, 7570), det(5000, 7170, 5400, 7770)],
    ];
    expect(metricOf(v2, flatbed).countCensus()).toEqual({ crossed: 0, inherited: 1 });
    const car = (y2: number) => det(5000, y2 - 400, 5400, y2, 2);
    const m = metricOf(v2, [[car(7400)], [car(7500)], [car(7700)]]);
    expect(m.countCensus()).toEqual({ crossed: 1, inherited: 0 });
    expect(m.diagnostics()).toEqual(["counts 1: crossed 1, inherited 0"]);
  });
});

describe("parents and thresholds", () => {
  // Track 1 crosses downward and counts at step 1 (side +1). A small box then appears inside its last box (IoU below
  // iouMin, so it starts a track rather than matching), inside the band, and then moves above the line.
  const crossing = [[det(4500, 6200, 5500, 7400)], [det(4500, 6500, 5500, 7700)]];
  const child = (x1: number) => [det(x1, 7200, x1 + 100, 7600), det(x1, 7050, x1 + 100, 7450)];

  test("a track lost for up to maxAgeSamples is still a parent; one lost longer is not", () => {
    const lost = (gap: number) => [
      ...crossing,
      ...Array.from({ length: gap }, () => [] as Detection[]),
      ...child(4800).map((d) => [d]),
    ];
    // Joined: the vehicle has counted, so the child's upward move is silent.
    expect(run(v2, lost(3))).toEqual([{ track: 1, dir: 1 }]);
    // Not joined: the child is born inside the band (side unknown) and its move above does not count either.
    expect(run(v2, lost(4))).toEqual([{ track: 1, dir: 1 }]);
    expect(joins(lost(3)).length).toBe(1);
    expect(joins(lost(4)).length).toBe(0);
  });

  test("containment of exactly contain qualifies, one unit less does not", () => {
    // Track 1's box at step 1 spans x 4500..5500; a 100-wide child starting at x 5420 has 80/100 inside.
    const steps = (x1: number) => {
      const [a, b] = child(x1);
      return [...crossing, [det(4500, 6550, 5500, 7750), a!], [det(4500, 6600, 5500, 7800), b!]];
    };
    expect(joins(steps(5420)).length).toBe(1);
    expect(joins(steps(5421)).length).toBe(0);
    expect(joins(steps(5420)).length).toBe(1);
    // v1 never joins.
    expect(metricOf(v1, steps(5420)).joinCensus()).toEqual([]);
  });
});

describe("parent selection: best IoU, then containment, then the lowest track id", () => {
  // Two tracks are born at step 0 (ids in detection order) and matched by identical boxes at step 1, when a 100 × 100
  // box born on the line (in the band) overlaps both of their step-0 boxes. It joins the one ranked first.
  const N = det(5000, 7500, 5100, 7600);
  const parentOf = (a: Detection, b: Detection) => {
    const lines = joins([
      [a, b],
      [a, b, N],
    ]);
    expect(lines).toEqual([expect.stringMatching(/^join band t=100ms track 3 -> [12] distance 0$/)]);
    return Number(lines[0]!.match(/-> (\d)/)![1]);
  };
  const third = det(5000, 7450, 5100, 7550); // IoU with N 5000 / 15000 = 1/3; containment 1/2
  test("a higher IoU wins over a lower id", () => {
    expect(parentOf(third, det(5000, 7520, 5100, 7620))).toBe(2); // IoU 8000 / 12000 = 2/3
  });
  test("equal IoU: the higher containment wins", () => {
    // 100 × 60, 4000 inside N: IoU 4000 / 12000 = 1/3 (equal), containment 4000 / 6000 = 2/3 > 1/2.
    expect(parentOf(third, det(5000, 7560, 5100, 7620))).toBe(2);
  });
  test("equal IoU and containment: the lower track id wins, whichever box it is", () => {
    const below = det(5000, 7550, 5100, 7650); // 5000 inside N, like `third`
    expect(parentOf(third, below)).toBe(1);
    expect(parentOf(below, third)).toBe(1);
  });
});

describe("known failure modes", () => {
  test("same-side whole/part doubles remain (the w1 bus at 37.82 s)", () => {
    // A bus's whole box (track 1) and a box on its front (track 2), both born above the line: no join, two counts.
    const bus = (y2: number) => det(4000, y2 - 1500, 5000, y2, 5);
    const front = (y2: number) => det(4000, y2 - 600, 5000, y2, 2);
    const steps = [
      [bus(7000)],
      [bus(7100), front(7240)],
      [bus(7250), front(7390)],
      [bus(7400), front(7540)],
      [bus(7550), front(7690)],
      [bus(7700), front(7840)],
      [bus(7850)],
    ];
    expect(run(v2, steps)).toEqual(run(v1, steps));
    expect(run(v2, steps).length).toBe(2);
  });

  test("an opposite-side join counts at the birth frame, not an interpolated crossing", () => {
    // Track 1 above the line, not counted. A box overlapping it is born below the band at step 2 (frame 6): it joins
    // (opposite side) and the vehicle counts at once, timed at frame 6 = 200 ms.
    // A fragment box takes over track 1 at step 2, so the whole box is a birth.
    const steps = [
      [det(5000, 7000, 5400, 7450)],
      [det(5000, 7050, 5400, 7500)],
      [det(5000, 7100, 5400, 7520), det(5000, 7300, 5400, 7700)],
    ];
    const m = metricOf(v2, steps);
    expect(m.finish().metric.events).toEqual([{ tMs: 200, track: 2, dir: 1, cls: 7 }]);
  });

  test("a band join that never crosses the line itself counts uninterpolated, when it leaves the band", () => {
    // Review probe D. Track 1 is above the line, not counted. A box overlapping it is born at step 2 (frame 6) inside
    // the band but already past the line (y2 7620), so it joins (band) with track 1's side and has no zero crossing
    // of its own: the vehicle counts when it leaves the band, at step 3 (frame 9 = 300 ms).
    const P = (y2: number) => det(5000, y2 - 600, 5400, y2);
    const steps = [
      [P(7300)],
      [P(7400)],
      [P(7500), det(5000, 7020, 5400, 7620)],
      [P(7500), det(5000, 7100, 5400, 7700)],
    ];
    const m = metricOf(v2, steps);
    expect(m.finish().metric.events).toEqual([{ tMs: 300, track: 2, dir: 1, cls: 7 }]);
    expect(m.joinCensus()).toEqual(["join band t=200ms track 2 -> 1 distance 20"]);
    expect(m.countCensus()).toEqual({ crossed: 0, inherited: 1 });
  });

  test("a queued follower born above the line, overlapping a leader counted below the band, is never counted", () => {
    // Review probe C. Leader L crosses down and counts; it is then below the band (side +1), slowing in a queue. The
    // follower F, a distinct car behind it moving the same way, is first detected above the band (side −1) with its
    // box mostly inside L's: it joins L's vehicle (opposite side of L's track), which has counted, so F's own
    // crossing is silent. v1 counts both. The held-out comparison of the primary against v1 arbitrates this cost.
    const L = (y2: number) => det(5000, y2 - 900, 5600, y2, 2);
    const F = (y2: number) => det(5100, y2 - 500, 5500, y2, 2);
    const steps = [
      [L(7400)],
      [L(7500)],
      [L(7700)],
      [L(7750)],
      [L(7760), F(7480)],
      [L(7770), F(7500)],
      [L(7800), F(7560)],
      [L(7900), F(7650)],
      [L(8000), F(7700)],
      [F(7800)],
    ];
    expect(run(v1, steps)).toEqual([
      { track: 1, dir: 1 },
      { track: 2, dir: 1 },
    ]);
    expect(run(v2, steps)).toEqual([{ track: 1, dir: 1 }]);
    expect(joins(steps)).toEqual([expect.stringMatching(/^join opposite_side t=400ms track 2 -> 1 distance -120$/)]);
  });

  test("a follower born above an uncounted leader first seen below the line counts up at its birth (probe E)", () => {
    // Review probe E (TRACKER-DECISIONS.md, the scorer as amended on 2026-12-05). Leader L is first detected already
    // below the band (side +1), so its own crossing is never seen and it never counts. Follower F, a distinct car
    // moving down behind it, is first detected above the band (side −1) with its box mostly inside L's: it joins L's
    // uncounted vehicle (opposite side of L's track), and the vehicle counts at once from L's side to F's, upward, at
    // F's birth (frame 9 = 300 ms). F's own downward crossing (at 500 ms) is then silent. v1 counts F down at 500 ms.
    const L = (y2: number) => det(5000, y2 - 900, 5600, y2, 2);
    const F = (y2: number) => det(5100, y2 - 500, 5500, y2, 2);
    const steps = [
      [L(7720)],
      [L(7760)],
      [L(7800)],
      [L(7820), F(7480)],
      [L(7850), F(7520)],
      [L(7900), F(7600)],
      [L(7950), F(7700)],
      [L(8000), F(7800)],
      [F(7900)],
    ];
    expect(metricOf(v1, steps).finish().metric.events).toEqual([{ tMs: 500, track: 2, dir: 1, cls: 2 }]);
    const m = metricOf(v2, steps);
    expect(m.finish().metric.events).toEqual([{ tMs: 300, track: 2, dir: -1, cls: 2 }]);
    expect(m.joinCensus()).toEqual(["join opposite_side t=300ms track 2 -> 1 distance -120"]);
    expect(m.countCensus()).toEqual({ crossed: 0, inherited: 1 });
  });

  test("a distinct oncoming vehicle born across the line overlapping another merges with it", () => {
    // Car A (track 1) above the line. A truck moving up, born below the band with A's box inside its own
    // (containment 1.0), joins A's vehicle: the vehicle counts at once, down, and the truck's own upward crossing
    // is never counted.
    const steps = [
      [det(5000, 7200, 5200, 7400, 2)],
      [det(5000, 7250, 5200, 7450, 2), det(4900, 6900, 5500, 7700)],
      [det(4900, 6700, 5500, 7500)],
    ];
    expect(run(v1, steps)).toEqual([{ track: 2, dir: -1 }]);
    expect(run(v2, steps)).toEqual([{ track: 2, dir: 1 }]);
  });
});
