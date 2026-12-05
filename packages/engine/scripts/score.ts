// Score the frozen configuration on held-out windows: their detection dumps against their hand counts (replay only,
// no inference), and print the pass verdict of the primary and of the comparator, and the outcome.
//
//   bun packages/engine/scripts/score.ts --spec specs/<hash>.json --dump <file.jsonl.gz> --truth <truth.json> \
//       [--dump ... --truth ...] [--joins]
//
// Each --dump pairs with the --truth at the same position: a JSON file {"events": [{"tMs", "dir"}]} (dir +1 down
// toward the camera, −1 up), the blind hand count of that window. Nothing is configurable here: the primary is the
// spec's own configuration, the comparator greedy_iou_v1 with the spec's iouMin and maxAgeSamples, the tolerance
// matchMsOf(spec) and the pass rule verdictOf (src/replay.ts), all pre-declared in TRACKER-DECISIONS.md. Candidate
// rules are explored on dev windows with scripts/evaluate.ts.

import { decodeSpec } from "@parallax/core";
import { basename } from "node:path";
import { parseArgs } from "node:util";
import {
  compareToTruth,
  configOf,
  loadDump,
  matchMsOf,
  replay,
  verdictOf,
  type ReplayConfig,
  type TruthEvent,
  type WindowScore,
} from "../src/replay";

const { values } = parseArgs({
  options: {
    spec: { type: "string" },
    dump: { type: "string", multiple: true },
    truth: { type: "string", multiple: true },
    joins: { type: "boolean" },
  },
});
const dumps = values.dump ?? [];
if (!values.spec || !dumps.length || dumps.length !== values.truth?.length) {
  console.error("usage: score.ts --spec <file> (--dump <file.jsonl.gz> --truth <file.json>)... [--joins]");
  process.exit(64);
}
const spec = decodeSpec(await Bun.file(values.spec).bytes());
const primary = configOf(spec.spec);
const configs: { name: string; config: ReplayConfig }[] = [
  { name: `primary (${primary.tracker.kind})`, config: primary },
  {
    name: "comparator (greedy_iou_v1)",
    config: {
      ...primary,
      tracker: { kind: "greedy_iou_v1", iouMin: primary.tracker.iouMin, maxAgeSamples: primary.tracker.maxAgeSamples },
    },
  },
];
const matchMs = matchMsOf(spec.spec);
console.log(`spec ${spec.hash}; tolerance ${matchMs} ms`);

const windows = await Promise.all(
  dumps.map(async (file, i) => ({
    name: basename(file).replace(/\.jsonl\.gz$/, ""),
    dump: await loadDump(file),
    truth: ((await Bun.file(values.truth![i]!).json()) as { events: TruthEvent[] }).events,
  })),
);
// Held-out windows are scored only from dumps read under this very spec, not merely under its detection recipe.
for (const w of windows)
  if (w.dump.header.reading.spec !== spec.hash) {
    console.error(`${w.name}: its reading was made under spec ${w.dump.header.reading.spec}, not ${spec.hash}`);
    process.exit(65);
  }
const fmt = (e: { tMs: number; dir: number }) => `${(e.tMs / 1000).toFixed(2)} s ${e.dir > 0 ? "down" : "up"}`;
const passed = new Map<string, boolean>();
for (const { name, config } of configs) {
  console.log(`\n${name}`);
  const scores: WindowScore[] = [];
  for (const w of windows) {
    const { value, metric, joins } = replay(w.dump, spec, config);
    const errors = compareToTruth(metric.events, w.truth, matchMs);
    const down = metric.events.filter((e) => e.dir === 1).length;
    const tDown = w.truth.filter((e) => e.dir === 1).length;
    scores.push({ window: w.name, value, hand: w.truth.length, errors });
    console.log(
      `  ${w.name}: ${value} (${down}/${value - down}) vs hand ${w.truth.length} (${tDown}/${w.truth.length - tDown})`,
    );
    for (const e of errors) console.log(`    ${e.kind} ${fmt(e)}`);
    if (values.joins) for (const j of joins) console.log(`    ${j}`);
  }
  const v = verdictOf(scores);
  for (const w of v.windows)
    console.log(
      `  ${w.pass ? "ok  " : "FAIL"} ${w.window}: ${w.value} vs ${w.hand} (${w.value - w.hand >= 0 ? "+" : ""}${w.value - w.hand})`,
    );
  const pct = v.pooled.vehicles ? ((100 * v.pooled.errors) / v.pooled.vehicles).toFixed(2) : "n/a";
  console.log(
    `  ${v.pooled.pass ? "ok  " : "FAIL"} pooled: ${v.pooled.errors} misses/extras over ${v.pooled.vehicles} hand-counted vehicles (${pct}%, limit 2%); wrong directions ${v.wrongDirections} (not gating)`,
  );
  console.log(`  verdict: ${v.pass ? "PASS" : "FAIL"}`);
  passed.set(name, v.pass);
}
const [p, c] = configs.map((x) => passed.get(x.name)!);
console.log(
  `\noutcome: ${
    p
      ? "the primary passes: ship it"
      : c
        ? 'the primary fails and the comparator passes: ship greedy_iou_v1, "selected on held-out, unconfirmed"'
        : "both fail: no accuracy claim"
  }`,
);
