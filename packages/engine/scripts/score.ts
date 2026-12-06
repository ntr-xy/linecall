// Score the frozen configuration on held-out windows: each window's detection dump against its blind hand count
// (replay only, no inference), and print the view results apart, the pass verdict of the primary and of the
// comparator, and the outcome.
//
//   bun packages/engine/scripts/score.ts --manifest <manifest.json> [--joins]
//
// The manifest (TRACKER-DECISIONS.md, the scorer as amended on 2026-12-05), paths relative to its own directory:
//   {"lock": "<repository-relative specs lock>",
//    "windows": [{"name", "feed", "start": "<RFC 3339>", "reading": "<file.json>", "dump": "<file.jsonl.gz>" | null,
//                 "truth": "<file.json>"}]}
// A window's spec is its feed's spec in the lock (FEEDS), never a path; the lock must agree with the repository
// (verifyLock). `reading` is the Reading the engine gave for the window (dump-detections.ts --reading); a feed failure
// has no dump and is excluded, every other window is scored, whatever its view; its view is reported apart. `truth`
// is the window's blind hand count (packages/engine/HANDCOUNT.md). Nothing is configurable here: the primary is each
// window's spec's own configuration, the comparator greedy_iou_v1 with that spec's iouMin and maxAgeSamples, the
// tolerance matchMsOf(spec), the pass rule and the protocol's minimums verdictOf (src/replay.ts), all pre-declared in
// TRACKER-DECISIONS.md. Candidate rules are explored on dev windows with scripts/evaluate.ts.

import {
  aimMatches,
  checkReading,
  decodeSpec,
  identityMatches,
  ReadingV2,
  type EncodedSpec,
  type Reading,
  type ViewResult,
} from "@parallax/core";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { ENGINE_VERSION } from "../src/engine";
import {
  compareToTruth,
  configOf,
  dumpIssues,
  loadDump,
  matchMsOf,
  MIN_VEHICLES,
  MIN_WINDOWS,
  replay,
  verdictOf,
  type Dump,
  type ReplayConfig,
  type TruthEvent,
  type WindowScore,
} from "../src/replay";
import { anchorsOf, HandCount, truthEvents } from "../src/handcount";
import { SpecTemplates, verifyLock } from "../src/spec-build";
import { parseRfc3339Ms } from "../src/time";
import { DECISIONS_FILE, PROTOCOL_FILE, recordedProtocolHashes } from "../src/view-calibration-protocol";

/** The feeds scored: each the name of its primary template in the lock (calibration/spec-templates.json). */
const FEEDS = ["tokyo-yasukuni", "jackson-town-square"] as const;

const REPO = resolve(import.meta.dir, "../../..");
const TEMPLATES = join(import.meta.dir, "../calibration/spec-templates.json");

const Manifest = z.strictObject({
  lock: z.string().min(1),
  windows: z
    .array(
      z.strictObject({
        name: z.string().regex(/^[A-Za-z0-9._-]+$/),
        feed: z.enum(FEEDS),
        start: z.string(),
        reading: z.string().min(1),
        dump: z.string().min(1).nullable(),
        truth: z.string().min(1),
      }),
    )
    .min(1)
    .refine((ws) => new Set(ws.map((w) => w.name)).size === ws.length, "window names must be distinct"),
});

const { values } = parseArgs({ options: { manifest: { type: "string" }, joins: { type: "boolean" } } });
if (!values.manifest) {
  console.error("usage: score.ts --manifest <manifest.json> [--joins]");
  process.exit(64);
}
const refuse = (why: string): never => {
  console.error(`score: ${why}`);
  process.exit(65);
};
const base = dirname(resolve(values.manifest));
const at = (p: string) => resolve(base, p);
const manifest = Manifest.parse(await Bun.file(values.manifest).json());

// The lock, as the repository test verifies it; each feed's spec from it.
const lock = await verifyLock(REPO, manifest.lock, SpecTemplates.parse(await Bun.file(TEMPLATES).json()), {
  recorded: recordedProtocolHashes(await Bun.file(DECISIONS_FILE).text()),
  protocol: await Bun.file(PROTOCOL_FILE).bytes(),
});
const specs = new Map<string, EncodedSpec>();
for (const feed of new Set(manifest.windows.map((w) => w.feed))) {
  const locked = lock.specs.find((s) => s.name === feed) ?? refuse(`the lock ${manifest.lock} has no feed ${feed}`);
  specs.set(feed, decodeSpec(await Bun.file(join(REPO, lock.dir, `${locked.spec}.json`)).bytes()));
}

type Scored = {
  name: string;
  spec: EncodedSpec;
  reading: Reading & { view: ViewResult };
  dump: Dump;
  truth: TruthEvent[];
};
const scored: Scored[] = [];
const excluded: { name: string; status: string }[] = [];
/** Each truth file's sha256, to compare with the one committed before the window was scored (HANDCOUNT.md). */
const truths: string[] = [];
for (const w of manifest.windows) {
  const spec = specs.get(w.feed)!;
  const startMs = parseRfc3339Ms(w.start);
  const reading = ReadingV2.parse(await Bun.file(at(w.reading)).json());
  try {
    checkReading(reading, spec, reading.source);
  } catch (e) {
    refuse(`${w.name}: its reading does not follow ${w.feed}'s spec ${spec.hash}: ${(e as Error).message}`);
  }
  if (reading.window.startMs !== startMs)
    refuse(`${w.name}: its reading is of ${reading.window.startMs}, not ${w.start}`);
  const truthBytes = await Bun.file(at(w.truth)).bytes();
  truths.push(
    `  truth ${w.name}: ${w.truth} sha256 ${new Bun.CryptoHasher("sha256").update(truthBytes).digest("hex")}`,
  );
  const hand = HandCount.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(truthBytes)));
  if (hand.window.feed !== w.feed || parseRfc3339Ms(hand.window.start) !== startMs)
    refuse(`${w.name}: its hand count is of ${hand.window.feed} ${hand.window.start}`);
  truths.push(`    ${anchorsOf(hand)}`);
  if (hand.footage.video !== reading.source.id) refuse(`${w.name}: its hand count is of video ${hand.footage.video}`);
  const truth = truthEvents(hand);
  if (truth.some((e) => e.tMs < 0 || e.tMs >= spec.spec.window.lengthS * 1000))
    refuse(`${w.name}: its hand count lists a vehicle whose anchor row is outside the window`);
  if (reading.status === "missing_segments" || reading.status === "feed_down") {
    if (w.dump !== null) refuse(`${w.name}: a ${reading.status} reading has no footage, so no dump`);
    excluded.push({ name: w.name, status: reading.status });
    continue;
  }
  if (w.dump === null) refuse(`${w.name}: a ${reading.status} reading needs its dump`);
  const dump = await loadDump(at(w.dump!));
  const issues = dumpIssues(dump.header, reading, spec, ENGINE_VERSION);
  if (issues.length) refuse(`${w.name}: its dump cannot be scored: ${issues.join("; ")}`);
  if (hand.footage.firstPdtMs !== dump.header.firstPdtMs || hand.footage.fps !== dump.header.fps)
    refuse(`${w.name}: its hand count's footage (first PDT, fps) is not its dump's: frames would not be the same`);
  scored.push({ name: w.name, spec, reading, dump, truth });
}

console.log(`lock ${manifest.lock}; engine ${ENGINE_VERSION}`);
for (const [feed, spec] of specs) console.log(`  ${feed}: spec ${spec.hash}, tolerance ${matchMsOf(spec.spec)} ms`);
for (const t of truths) console.log(t);
for (const x of excluded) console.log(`  excluded ${x.name}: ${x.status} (a feed failure)`);

// The view, reported apart: never an exclusion.
console.log("\nview (reported, not gating the count)");
for (const w of scored) {
  const { identity: id, aim } = w.reading.view;
  const aimText = aim.measured
    ? `tx ${aim.tx} ty ${aim.ty} scale ${aim.scale} roll ${aim.roll} (≤ ${aim.maxShift}/${aim.maxScale}/${aim.maxRoll})`
    : "unmeasured";
  console.log(
    `  ${w.name}: ${w.reading.status}; identity ${id.score} vs ${id.threshold} ${identityMatches(id) ? "match" : "MISMATCH"}; aim ${aimText} ${aimMatches(aim) ? "match" : "MISMATCH"}`,
  );
}
const tally = (f: (v: ViewResult) => boolean) => scored.filter((w) => f(w.reading.view)).length;
console.log(
  `  identity ${tally((v) => identityMatches(v.identity))}/${scored.length} match; aim ${tally((v) => aimMatches(v.aim))}/${scored.length} match`,
);

const fmt = (e: { tMs: number; dir: number }) => `${(e.tMs / 1000).toFixed(2)} s ${e.dir > 0 ? "down" : "up"}`;
const configs: { name: string; of: (spec: EncodedSpec) => ReplayConfig }[] = [
  { name: "primary (each feed's spec)", of: (s) => configOf(s.spec) },
  {
    name: "comparator (greedy_iou_v1)",
    of: (s) => {
      const c = configOf(s.spec);
      return {
        ...c,
        tracker: { kind: "greedy_iou_v1", iouMin: c.tracker.iouMin, maxAgeSamples: c.tracker.maxAgeSamples },
      };
    },
  },
];
const passed: boolean[] = [];
let underpowered = false;
for (const { name, of } of configs) {
  console.log(`\n${name}`);
  const scores: WindowScore[] = [];
  for (const w of scored) {
    const { value, metric, joins } = replay(w.dump, w.spec, of(w.spec));
    const errors = compareToTruth(metric.events, w.truth, matchMsOf(w.spec.spec));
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
  console.log(
    `  minimums: ${scores.length} windows (≥ ${MIN_WINDOWS}), ${v.pooled.vehicles} vehicles (≥ ${MIN_VEHICLES})${v.underpowered ? ": UNDERPOWERED" : ""}`,
  );
  console.log(`  verdict: ${v.pass ? "PASS" : "FAIL"}${v.underpowered ? " (underpowered)" : ""}`);
  passed.push(v.pass);
  underpowered = v.underpowered;
}
const [p, c] = passed;
console.log(
  `\noutcome: ${
    p
      ? "the primary passes: ship it"
      : c
        ? 'the primary fails and the comparator passes: ship greedy_iou_v1, "selected on held-out, unconfirmed"'
        : "both fail: no accuracy claim"
  }${underpowered ? `\n  UNDERPOWERED: below the protocol's minimums (${MIN_WINDOWS} windows, ${MIN_VEHICLES} vehicles); no accuracy claim` : ""}`,
);
