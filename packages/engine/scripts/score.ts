// Score a configuration on detection dumps against hand counts, in seconds (no inference).
//
//   bun packages/engine/scripts/score.ts --spec specs/<hash>.json --dump <file.jsonl.gz> --truth <truth.json> \
//       [--dump ... --truth ...] [--tracker greedy_iou_v1|greedy_iou_v2] [--iou-min N] [--max-age N] \
//       [--track-contain N] [--nms N] [--contain N] [--joins]
//
// Each --dump pairs with the --truth at the same position: a JSON file {"events": [{"tMs", "dir"}]} (dir +1 down
// toward the camera, −1 up), the hand count of that window. The spec gives the geometry and the defaults; the flags
// override NMS (nms, contain) and tracker parameters, so any (pixels and model: the dump; NMS; tracker) is scored the
// same way. Held-out windows are scored from their dumps (scripts/dump-detections.ts) and blind counts.

import { decodeSpec } from "@parallax/core";
import { parseArgs } from "node:util";
import { compareToTruth, configOf, loadDump, replay, type ReplayConfig } from "../src/replay";

const { values } = parseArgs({
  options: {
    spec: { type: "string" },
    dump: { type: "string", multiple: true },
    truth: { type: "string", multiple: true },
    tracker: { type: "string" },
    "iou-min": { type: "string" },
    "max-age": { type: "string" },
    "track-contain": { type: "string" },
    nms: { type: "string" },
    contain: { type: "string" },
    joins: { type: "boolean" },
  },
});
const dumps = values.dump ?? [];
if (!values.spec || !dumps.length || dumps.length !== values.truth?.length) {
  console.error("usage: score.ts --spec <file> (--dump <file.jsonl.gz> --truth <file.json>)... [overrides]");
  process.exit(64);
}
const spec = decodeSpec(await Bun.file(values.spec).bytes()).spec;
const base = configOf(spec);
const num = (v: string | undefined, d: number) => (v === undefined ? d : Number(v));
const iouMin = num(values["iou-min"], base.tracker.iouMin);
const maxAgeSamples = num(values["max-age"], base.tracker.maxAgeSamples);
const kind = values.tracker ?? base.tracker.kind;
const tracker: ReplayConfig["tracker"] =
  kind === "greedy_iou_v1"
    ? { kind, iouMin, maxAgeSamples }
    : kind === "greedy_iou_v2"
      ? {
          kind,
          iouMin,
          maxAgeSamples,
          contain: num(values["track-contain"], base.tracker.kind === "greedy_iou_v2" ? base.tracker.contain : 800),
        }
      : (() => {
          throw new Error(`unknown tracker ${kind}`);
        })();
const config: ReplayConfig = { nms: num(values.nms, base.nms), contain: num(values.contain, base.contain), tracker };
console.log(`config ${JSON.stringify(config)}`);

let vehicles = 0;
let wrong = 0;
for (const [i, file] of dumps.entries()) {
  const dump = await loadDump(file);
  const truth = (await Bun.file(values.truth![i]!).json()).events as { tMs: number; dir: 1 | -1 }[];
  const { value, metric, joins } = replay(dump, spec, config);
  const errors = compareToTruth(metric.events, truth);
  const down = metric.events.filter((e) => e.dir === 1).length;
  const tDown = truth.filter((e) => e.dir === 1).length;
  vehicles += truth.length;
  wrong += errors.filter((e) => e.kind !== "wrong_direction").length;
  console.log(`${file}: ${value} (${down}/${value - down}) vs hand ${truth.length} (${tDown}/${truth.length - tDown})`);
  for (const e of errors) console.log(`  ${e.kind} ${(e.tMs / 1000).toFixed(2)} s ${e.dir > 0 ? "down" : "up"}`);
  if (values.joins) for (const j of joins) console.log(`  ${j}`);
}
console.log(
  `pooled: ${wrong} misses/extras over ${vehicles} hand-counted vehicles (${((100 * wrong) / vehicles).toFixed(2)}%)`,
);
