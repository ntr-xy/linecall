// Evaluate a candidate tracker rule on the committed dev dumps in one command (replay only, seconds).
//
//   bun packages/engine/scripts/evaluate.ts [--rule <module.ts>] [--model 640x320|640x640|all] [--joins]
//
// For every dev window in test/golden.json and each model's dump, it replays:
//   comparator  greedy_iou_v1 (the primary spec's parameters)
//   primary     the primary spec's tracker (greedy_iou_v2)
//   candidate   greedy_iou_v2 with --rule's default export vetoing joins (scripts/candidates/), if given
// and prints each one's count and split against the hand count, its per-event differences from the hand count
// (miss / extra / wrong direction, with times), the events the candidate adds or drops relative to the primary, and
// pooled totals. Held-out windows are scored the same way with scripts/score.ts from their own dumps.

import { decodeSpec, type Spec } from "@parallax/core";
import { basename, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { JoinCandidate, TrackerExperiment } from "../src/line-crossing";
import { compareToTruth, loadDump, matchMsOf, replay, type ReplayConfig, type ScoreError } from "../src/replay";
import { dumpFile, loadGolden, specFile } from "../test/fixtures";

const { values } = parseArgs({
  options: { rule: { type: "string" }, model: { type: "string" }, joins: { type: "boolean" } },
});
const golden = await loadGolden();
const primary = decodeSpec(await Bun.file(specFile(golden.primary)).bytes()).spec;
if (primary.metric.kind !== "line_crossing" || primary.metric.tracker.kind !== "greedy_iou_v2")
  throw new Error("the primary spec is line_crossing with greedy_iou_v2");
const v2 = primary.metric.tracker;
const primaryModel = Object.entries(golden.dumpSpecs).find(([, h]) => h === golden.primary)![0];
const models = values.model === "all" ? Object.keys(golden.dumpSpecs) : [values.model ?? primaryModel];
const rule: ((c: JoinCandidate) => boolean) | null = values.rule ? (await import(resolve(values.rule))).default : null;

type Config = { name: string; tracker: ReplayConfig["tracker"]; experiment: TrackerExperiment };
const configs: Config[] = [
  {
    name: "comparator v1",
    tracker: { kind: "greedy_iou_v1", iouMin: v2.iouMin, maxAgeSamples: v2.maxAgeSamples },
    experiment: {},
  },
  { name: "primary v2", tracker: v2, experiment: {} },
  ...(rule
    ? [{ name: `candidate ${basename(values.rule!, ".ts")}`, tracker: v2, experiment: { joinPolicy: rule } }]
    : []),
];

const fmt = (e: { tMs: number; dir: number }) => `${(e.tMs / 1000).toFixed(2)}s ${e.dir > 0 ? "down" : "up"}`;
const pooled = new Map<string, { vehicles: number; errors: ScoreError[] }>();
for (const model of models)
  for (const w of golden.windows) {
    const specHash = golden.dumpSpecs[model];
    if (!specHash) throw new Error(`no dumps for model ${model}`);
    const encoded = decodeSpec(await Bun.file(specFile(specHash)).bytes());
    const spec: Spec = encoded.spec;
    const dump = await loadDump(dumpFile(`${w.name}-${model}.jsonl.gz`));
    const t = w.handTruth;
    console.log(`\n${w.name} ${model}: hand count ${t.value} (${t.down} down / ${t.up} up)`);
    const results = new Map<string, ReturnType<typeof replay>>();
    for (const c of configs) {
      const r = replay(
        dump,
        encoded,
        { nms: spec.detector.nms, contain: spec.detector.contain, tracker: c.tracker },
        c.experiment,
      );
      results.set(c.name, r);
      const errors = compareToTruth(r.metric.events, t.events, matchMsOf(spec));
      const down = r.metric.events.filter((e) => e.dir === 1).length;
      const key = `${model} ${c.name}`;
      const p = pooled.get(key) ?? { vehicles: 0, errors: [] };
      p.vehicles += t.value;
      p.errors.push(...errors);
      pooled.set(key, p);
      console.log(
        `  ${c.name.padEnd(16)} ${r.value} (${down}/${r.value - down})  ${errors.map((e) => `${e.kind} ${fmt(e)}`).join(", ") || "exact"}`,
      );
      if (values.joins) for (const j of r.joins) console.log(`      ${j}`);
    }
    if (rule) {
      const key = (e: { tMs: number; dir: number; cls: number }) => `${e.tMs}/${e.dir}/${e.cls}`;
      const p = new Set(results.get("primary v2")!.metric.events.map(key));
      const c = results.get(configs[2]!.name)!.metric.events;
      const cs = new Set(c.map(key));
      const added = c.filter((e) => !p.has(key(e)));
      const dropped = results.get("primary v2")!.metric.events.filter((e) => !cs.has(key(e)));
      if (added.length || dropped.length)
        console.log(`  candidate vs primary: +[${added.map(fmt).join(", ")}] −[${dropped.map(fmt).join(", ")}]`);
    }
  }

console.log("\npooled (misses + extras; wrong directions separately):");
for (const [key, p] of pooled) {
  const wrong = p.errors.filter((e) => e.kind === "wrong_direction").length;
  const n = p.errors.length - wrong;
  console.log(`  ${key}: ${n}/${p.vehicles} (${((100 * n) / p.vehicles).toFixed(2)}%), wrong direction ${wrong}`);
}
