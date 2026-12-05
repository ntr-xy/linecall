// Regenerate golden.json's runs from the committed detection dumps (replay only: no inference, seconds).
//
//   bun packages/engine/scripts/golden.ts                    # rewrite the runs in test/golden.json, print the table
//   bun packages/engine/scripts/golden.ts --lock <lock.json> # move the goldens to another lock's specs
//
// The chain that produces a golden: scripts/fixtures.ts materialize (the pinned segments) ->
// scripts/dump-detections.ts (the full engine, one dump per window and model) -> this script (every tracker over
// every dump, scored against the hand count). Each run records its dump's sha256 and rows' sha256. Known errors keep
// their written causes; an error without one is listed as UNEXPLAINED, which the tests refuse until it is explained.
//
// --lock (a repository-relative path) replaces golden.json's lock by another, e.g. the calibrated specs after
// calibration: each model's spec becomes the new lock's spec of the model's template. Refused if a model's detection
// recipe would change (its dumps would not replay) or if any run's events change: a new lock may change only the view.

import { detectionRecipeHash } from "@parallax/core";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { compareToTruth, loadDump, matchMsOf, replay, type ReplayConfig } from "../src/replay";
import { SpecsLock } from "../src/spec-build";
import { dumpFile, GOLDEN_FILE, goldenSpecs, loadGolden, REPO, type Golden, type Run } from "../test/fixtures";

const { values } = parseArgs({ options: { lock: { type: "string" } } });
const before = await loadGolden();
let golden: Golden = before;
if (values.lock) {
  const lock = SpecsLock.parse(await Bun.file(join(REPO, values.lock)).json());
  const models = Object.fromEntries(
    Object.entries(before.models).map(([model, m]) => {
      const locked = lock.specs.find((s) => s.name === m.template);
      if (!locked) throw new Error(`the lock ${values.lock} has no spec of template ${m.template}`);
      return [model, { ...m, spec: locked.spec }];
    }),
  );
  golden = { ...before, lock: values.lock, models };
}
const specs = await goldenSpecs(golden);
for (const [model, encoded] of specs.models)
  if (detectionRecipeHash(encoded.spec) !== before.models[model]!.recipe)
    throw new Error(
      `model ${model}: the new spec's detection recipe is not its dumps' ${before.models[model]!.recipe}`,
    );
const primary = specs.primary.spec;
if (primary.metric.kind !== "line_crossing" || primary.metric.tracker.kind !== "greedy_iou_v2")
  throw new Error("the primary spec is line_crossing with greedy_iou_v2");
const v2 = primary.metric.tracker;
const trackers: Record<Run["tracker"], ReplayConfig["tracker"]> = {
  greedy_iou_v1: { kind: "greedy_iou_v1", iouMin: v2.iouMin, maxAgeSamples: v2.maxAgeSamples },
  greedy_iou_v2: v2,
};

const runs: Run[] = [];
const table: string[] = [];
for (const w of golden.windows)
  for (const [model, encoded] of specs.models) {
    const file = `${w.name}-${model}.jsonl.gz`;
    const dump = await loadDump(dumpFile(file));
    if (dump.header.startMs !== w.startMs) throw new Error(`${file} was not made for ${w.name}`);
    const spec = encoded.spec;
    for (const [kind, tracker] of Object.entries(trackers) as [Run["tracker"], ReplayConfig["tracker"]][]) {
      const { value, metric } = replay(dump, encoded, {
        nms: spec.detector.nms,
        contain: spec.detector.contain,
        tracker,
      });
      const down = metric.events.filter((e) => e.dir === 1).length;
      const errors = compareToTruth(metric.events, w.handTruth.events, matchMsOf(spec));
      runs.push({
        window: w.name,
        dump: file,
        dumpSha256: dump.sha256,
        rowsSha256: dump.rowsSha256,
        tracker: kind,
        value,
        down,
        up: value - down,
        events: metric.events,
        errors,
      });
      const errs = errors.map((e) => `${e.kind} ${(e.tMs / 1000).toFixed(2)}s ${e.dir > 0 ? "down" : "up"}`).join(", ");
      table.push(
        `${w.name.padEnd(12)} ${model} ${kind.padEnd(14)} ${value} (${down}/${value - down})  ${errs || "no errors"}`,
      );
    }
  }
if (values.lock)
  for (const r of runs) {
    const old = before.runs.find((o) => o.dump === r.dump && o.tracker === r.tracker);
    if (!old || !Bun.deepEquals(old.events, r.events))
      throw new Error(`${r.dump} ${r.tracker}: the events change under ${values.lock}`);
  }

const primaryErrors = runs
  .filter((r) => r.tracker === "greedy_iou_v2" && r.dump.endsWith(`-${golden.primary}.jsonl.gz`))
  .flatMap((r) => r.errors.map((e) => ({ window: r.window, ...e })));
const knownErrors = primaryErrors.map((e) => ({
  ...e,
  cause:
    golden.knownErrors.find((k) => k.window === e.window && k.kind === e.kind && k.tMs === e.tMs && k.dir === e.dir)
      ?.cause ?? "UNEXPLAINED",
}));
await Bun.write(GOLDEN_FILE, JSON.stringify({ ...golden, runs, knownErrors }, null, 2) + "\n");
console.log(table.join("\n"));
