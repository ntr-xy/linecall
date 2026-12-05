// Regenerate golden.json's runs from the committed detection dumps (replay only: no inference, seconds).
//
//   bun packages/engine/scripts/golden.ts            # rewrite the runs in test/golden.json, print the table
//
// The chain that produces a golden: scripts/fixtures.ts materialize (the pinned segments) ->
// scripts/dump-detections.ts (the full engine, one dump per window and model) -> this script (every tracker over
// every dump, scored against the hand count). Each run records its dump's sha256. Known errors keep their written
// causes; an error without one is listed as UNEXPLAINED, which the tests refuse until it is explained.

import { decodeSpec, type Spec } from "@parallax/core";
import { compareToTruth, loadDump, matchMsOf, replay, type ReplayConfig } from "../src/replay";
import { dumpFile, GOLDEN_FILE, loadGolden, specFile, type Golden, type Run } from "../test/fixtures";

const golden = await loadGolden();
const primary = decodeSpec(await Bun.file(specFile(golden.primary)).bytes()).spec;
const primaryModel = modelOf(golden, golden.primary);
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
  for (const [model, specHash] of Object.entries(golden.dumpSpecs)) {
    const file = `${w.name}-${model}.jsonl.gz`;
    const dump = await loadDump(dumpFile(file));
    if (dump.header.startMs !== w.startMs) throw new Error(`${file} was not made for ${w.name}`);
    const encoded = decodeSpec(await Bun.file(specFile(specHash)).bytes());
    const spec: Spec = encoded.spec;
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

const primaryErrors = runs
  .filter((r) => r.tracker === "greedy_iou_v2" && r.dump.endsWith(`-${primaryModel}.jsonl.gz`))
  .flatMap((r) => r.errors.map((e) => ({ window: r.window, ...e })));
const knownErrors = primaryErrors.map((e) => ({
  ...e,
  cause:
    golden.knownErrors.find((k) => k.window === e.window && k.kind === e.kind && k.tMs === e.tMs && k.dir === e.dir)
      ?.cause ?? "UNEXPLAINED",
}));
await Bun.write(GOLDEN_FILE, JSON.stringify({ ...golden, runs, knownErrors }, null, 2) + "\n");
console.log(table.join("\n"));

function modelOf(g: Golden, spec: string): string {
  const m = Object.entries(g.dumpSpecs).find(([, h]) => h === spec);
  if (!m) throw new Error(`no dumps for spec ${spec}`);
  return m[0];
}
