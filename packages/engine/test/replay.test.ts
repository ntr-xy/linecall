// Fast goldens: both trackers over the committed detection dumps of the three Tokyo windows and both models
// (seconds, no inference). Every run must equal what golden.json pins, the primary configuration's errors against
// the hand count must be exactly the explained known errors, and the w1 long-vehicle cases must behave as described.

import { describe, expect, test } from "bun:test";
import { decodeSpec, detectionRecipeHash, encodeSpec, type EncodedSpec } from "@parallax/core";
import { compareToTruth, configOf, loadDump, matchMsOf, replay, type ReplayConfig } from "../src/replay";
import { dumpFile, loadGolden, specFile, type Run } from "./fixtures";

const golden = await loadGolden();
const specs = new Map<string, EncodedSpec>();
for (const h of new Set([golden.primary, ...Object.values(golden.dumpSpecs)]))
  specs.set(h, decodeSpec(await Bun.file(specFile(h)).bytes()));
const primary = specs.get(golden.primary)!.spec;
if (primary.metric.kind !== "line_crossing" || primary.metric.tracker.kind !== "greedy_iou_v2")
  throw new Error("the primary spec is line_crossing with greedy_iou_v2");
const v2 = primary.metric.tracker;
const trackers: Record<Run["tracker"], ReplayConfig["tracker"]> = {
  greedy_iou_v1: { kind: "greedy_iou_v1", iouMin: v2.iouMin, maxAgeSamples: v2.maxAgeSamples },
  greedy_iou_v2: v2,
};
const specOfDump = (dump: string) => specs.get(golden.dumpSpecs[dump.replace(/^.*-(\d+x\d+)\.jsonl\.gz$/, "$1")]!)!;

async function rerun(run: Run) {
  const dump = await loadDump(dumpFile(run.dump));
  const encoded = specOfDump(run.dump);
  const spec = encoded.spec;
  return {
    dump,
    ...replay(dump, encoded, {
      nms: spec.detector.nms,
      contain: spec.detector.contain,
      tracker: trackers[run.tracker],
    }),
  };
}

for (const run of golden.runs)
  test(`replay ${run.dump} with ${run.tracker}: ${run.value} (${run.down}/${run.up})`, async () => {
    const { dump, value, metric } = await rerun(run);
    expect(dump.sha256).toBe(run.dumpSha256);
    expect(dump.rowsSha256).toBe(run.rowsSha256);
    expect(metric.events).toEqual(run.events);
    expect(value).toBe(run.value);
    const w = golden.windows.find((x) => x.name === run.window)!;
    expect(compareToTruth(metric.events, w.handTruth.events, matchMsOf(specOfDump(run.dump).spec))).toEqual(run.errors);
  });

test("count census: on every dump, every count is by a track that itself left its previous side", async () => {
  for (const run of golden.runs) {
    const { counts, value } = await rerun(run);
    expect(counts.unchanged, run.dump).toBe(0);
    expect(counts.crossed + counts.inherited, run.dump).toBeGreaterThanOrEqual(value); // the window's, and the rolls'
    if (run.tracker === "greedy_iou_v1") expect(counts.inherited, run.dump).toBe(0);
  }
});

test("the primary configuration's errors against the hand count are exactly the known, explained ones", () => {
  const model = Object.entries(golden.dumpSpecs).find(([, h]) => h === golden.primary)![0];
  const errors = golden.runs
    .filter((r) => r.tracker === v2.kind && r.dump.endsWith(`-${model}.jsonl.gz`))
    .flatMap((r) => r.errors.map((e) => ({ window: r.window, ...e })));
  expect(golden.knownErrors.map(({ cause: _, ...e }) => e)).toEqual(errors);
  for (const k of golden.knownErrors) expect(k.cause, `${k.window} ${k.kind} ${k.tMs}`).not.toBe("UNEXPLAINED");
});

describe("w1 long vehicles (640x320 dump): boxes of one vehicle feeding several tracks", () => {
  const w1 = (tracker: Run["tracker"]) =>
    golden.runs.find(
      (r) => r.window === "tokyo-w1" && r.dump === "tokyo-w1-640x320.jsonl.gz" && r.tracker === tracker,
    )!;
  const at = (run: Run, kind: string, from: number, to: number) =>
    run.errors.filter((e) => e.kind === kind && e.tMs >= from && e.tMs < to).length;
  test("the flatbed truck (≈1.5 s): v1 loses it to a re-boxed track; v2 counts it once, down", () => {
    expect(at(w1("greedy_iou_v1"), "miss", 1000, 2000) + at(w1("greedy_iou_v1"), "wrong_direction", 1000, 2000)).toBe(
      1,
    );
    expect(w1("greedy_iou_v2").errors.filter((e) => e.tMs >= 1000 && e.tMs < 2000)).toEqual([]);
  });
  test("the bus (≈37.8 s): both trackers count its whole and front boxes twice (a same-side double, known)", () => {
    expect(at(w1("greedy_iou_v1"), "extra", 37000, 38500)).toBe(1);
    expect(at(w1("greedy_iou_v2"), "extra", 37000, 38500)).toBe(1);
  });
  test("the box truck (≈40.6 s): v1 counts its duplicate box again; v2 once", () => {
    expect(at(w1("greedy_iou_v1"), "extra", 40000, 41000)).toBe(1);
    expect(at(w1("greedy_iou_v2"), "extra", 40000, 41000)).toBe(0);
  });
});

test("a dump replays under every spec of its detection recipe, to its reading's value under the reading's spec", async () => {
  const dump = await loadDump(dumpFile("tokyo-w1-640x320.jsonl.gz"));
  const own = specOfDump("tokyo-w1-640x320.jsonl.gz");
  const other = specOfDump("tokyo-w1-640x640.jsonl.gz");
  expect(dump.header.recipe).toBe(detectionRecipeHash(own.spec));
  expect(() => replay(dump, other)).toThrow(
    `the dump was not made under the detection recipe of spec ${other.hash}: its recipe is ${dump.header.recipe}, ` +
      `not ${detectionRecipeHash(other.spec)}`,
  );
  expect(replay(dump, own).value).toBe(dump.header.reading.value);
  const stale = { ...dump, header: { ...dump.header, reading: { ...dump.header.reading, value: 37 } } };
  expect(() => replay(stale, own)).toThrow(/the dump's reading gave 37; replaying it under its own spec gives 39/);
  // Another configuration, or an experiment, is not the reading's: no value to agree with.
  const v1 = { kind: "greedy_iou_v1" as const, iouMin: 200, maxAgeSamples: 4 };
  expect(replay(stale, own, { ...configOf(own.spec), tracker: v1 }).value).toBe(39);
  expect(replay(stale, own, configOf(own.spec), { joinPolicy: () => true }).value).toBe(39);
  // Another spec of the same recipe (another tracker, other suppression) replays with no value to agree with.
  const sibling = encodeSpec({ ...own.spec, metric: { ...own.spec.metric, tracker: v1 } });
  expect(detectionRecipeHash(sibling.spec)).toBe(dump.header.recipe);
  expect(replay(stale, sibling).value).toBe(39);
  const looser = encodeSpec({ ...own.spec, detector: { ...own.spec.detector, nms: 450 } });
  expect(() => replay(stale, looser)).not.toThrow();
});

test("the experiment hook is neutral: allowing every join is v2, vetoing every join is v1", async () => {
  // scripts/evaluate.ts evaluates candidate join rules through this hook; it must not change anything by itself.
  for (const w of golden.windows) {
    const file = `${w.name}-640x320.jsonl.gz`;
    const dump = await loadDump(dumpFile(file));
    const encoded = specOfDump(file);
    const base = { nms: encoded.spec.detector.nms, contain: encoded.spec.detector.contain };
    const events = (tracker: ReplayConfig["tracker"], joinPolicy?: () => boolean) =>
      replay(dump, encoded, { ...base, tracker }, joinPolicy ? { joinPolicy } : {}).metric.events.map(
        ({ tMs, dir, cls }) => ({ tMs, dir, cls }),
      );
    expect(events(v2, () => true)).toEqual(events(v2));
    expect(events(v2, () => false)).toEqual(events(trackers.greedy_iou_v1));
  }
});
