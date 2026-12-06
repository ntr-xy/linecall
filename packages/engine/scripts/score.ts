// Score the frozen configuration on held-out windows: each window's detection dump against its blind hand count
// (replay only, no inference), and print the view results apart, the pass verdict of the primary and of the
// comparator, and the outcome.
//
//   bun packages/engine/scripts/score.ts --manifest <manifest.json> [--joins]
//
// The manifest (TRACKER-DECISIONS.md, the scorer as amended on 2026-12-05 and 2026-12-06; src/scoring.ts), paths
// relative to its own directory:
//   {"lock": "<repository-relative specs lock>",
//    "windows": [{"name", "feed", "start": "<RFC 3339>", "reading": "<file.json>", "dump": "<file.jsonl.gz>" | null,
//                 "truth": "<file.json>"}
//              | {"name", "feed", "start", "capture": "failed"} | {"name", "feed", "start", "shipped": false}]}
// A window's spec is its feed's spec in the lock (FEEDS), never a path; the lock must agree with the repository
// (verifyLock). `reading` is the engine's outcome for the window (dump-detections.ts --reading): its Reading, or the
// record of a capture that could not provide the window (UnreadCapture). An unread capture or a feed failure has no
// dump and is excluded, reported and counted against the minimums; every other window is scored, whatever its view;
// its view is reported apart. `truth` is the window's blind hand count (packages/engine/HANDCOUNT.md). A window whose
// capture failed outright (`"capture": "failed"`) is excluded only as the held-out declaration records it, and so is
// a window of a feed not shipped (`"shipped": false`: its camera got no view; no spec, truth or reading is read).
//
// Held-out windows are pinned by the committed declaration (handcounts/held-out.json, src/scoring.ts heldOutPins): a
// manifest naming any of them is refused unless it names exactly the declared set, the declared lock, and truth files
// of the declared sha256. A manifest of dev windows only is scored without those pins.
//
// Nothing is configurable here: the primary is each window's spec's own configuration, the comparator greedy_iou_v1
// with that spec's iouMin and maxAgeSamples, the tolerance matchMsOf(spec), the pass rule and the protocol's minimums
// verdictOf (src/replay.ts), all pre-declared in TRACKER-DECISIONS.md. Candidate rules are explored on dev windows with
// scripts/evaluate.ts.

import { aimMatches, decodeSpec, identityMatches, type EncodedSpec, type ViewResult } from "@parallax/core";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { ENGINE_VERSION } from "../src/engine";
import { anchorsOf, HandCount } from "../src/handcount";
import {
  compareToTruth,
  configOf,
  loadDump,
  matchMsOf,
  MIN_VEHICLES,
  MIN_WINDOWS,
  replay,
  verdictOf,
  type ReplayConfig,
  type WindowScore,
} from "../src/replay";
import {
  admitWindow,
  HELD_OUT_FILE,
  heldOutPins,
  HeldOutDeclaration,
  Manifest,
  ScoreRefusal,
  type Admitted,
} from "../src/scoring";
import { SpecTemplates, verifyLock } from "../src/spec-build";
import { DECISIONS_FILE, PROTOCOL_FILE, recordedProtocolHashes } from "../src/view-calibration-protocol";

const REPO = resolve(import.meta.dir, "../../..");
const TEMPLATES = join(import.meta.dir, "../calibration/spec-templates.json");

const { values } = parseArgs({ options: { manifest: { type: "string" }, joins: { type: "boolean" } } });
if (!values.manifest) {
  console.error("usage: score.ts --manifest <manifest.json> [--joins]");
  process.exit(64);
}
const base = dirname(resolve(values.manifest));
const at = (p: string) => resolve(base, p);
const sha256Of = (b: Uint8Array) => new Bun.CryptoHasher("sha256").update(b).digest("hex");

/**
 * Every window of the manifest scored, excluded or refused (src/scoring.ts), before anything is scored: the lock
 * first, then the held-out pins against it, then each window.
 */
async function admit(manifestFile: string) {
  const manifest = Manifest.parse(await Bun.file(manifestFile).json());
  // Each truth file by its bytes: its sha256 is the one committed before the window was scored (HANDCOUNT.md; for a
  // held-out window, the declaration's).
  const truths = new Map<string, { file: string; sha256: string; hand: HandCount }>();
  for (const w of manifest.windows) {
    if (!("truth" in w)) continue;
    const bytes = await Bun.file(at(w.truth)).bytes();
    const hand = HandCount.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
    truths.set(w.name, { file: w.truth, sha256: sha256Of(bytes), hand });
  }
  const lockSha256 = sha256Of(await Bun.file(join(REPO, manifest.lock)).bytes());
  // The lock, as the repository test verifies it: its specs, and its templates unbuilt for want of a view.
  const lock = await verifyLock(REPO, manifest.lock, SpecTemplates.parse(await Bun.file(TEMPLATES).json()), {
    recorded: recordedProtocolHashes(await Bun.file(DECISIONS_FILE).text()),
    protocol: await Bun.file(PROTOCOL_FILE).bytes(),
  });
  const declarationBytes = await Bun.file(HELD_OUT_FILE).bytes();
  const declarationSha256 = sha256Of(declarationBytes);
  const pins = heldOutPins(
    manifest,
    HeldOutDeclaration.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(declarationBytes))),
    { sha256: lockSha256, unshipped: lock.unshipped.map((u) => u.name) },
    new Map([...truths].map(([name, t]) => [name, t.sha256])),
  );

  // Each feed's spec from the lock.
  const specs = new Map<string, EncodedSpec>();
  for (const feed of new Set(manifest.windows.filter((w) => !("shipped" in w)).map((w) => w.feed))) {
    const locked = lock.specs.find((s) => s.name === feed);
    if (!locked) throw new ScoreRefusal(`the lock ${manifest.lock} has no feed ${feed}`);
    specs.set(feed, decodeSpec(await Bun.file(join(REPO, lock.dir, `${locked.spec}.json`)).bytes()));
  }

  const admitted: Admitted[] = [];
  for (const w of manifest.windows) {
    const read = "reading" in w;
    const files = {
      outcome: read ? await Bun.file(at(w.reading)).json() : null,
      truth: truths.get(w.name)?.hand ?? null,
      dump: read && w.dump !== null ? await loadDump(at(w.dump)) : null,
    };
    admitted.push(admitWindow(w, specs.get(w.feed), files, pins?.get(w.name), ENGINE_VERSION));
  }
  return { manifest, lockSha256, declarationSha256, truths, pins, specs, admitted };
}

const { manifest, lockSha256, declarationSha256, truths, pins, specs, admitted } = await admit(values.manifest).catch(
  (e: unknown) => {
    if (!(e instanceof ScoreRefusal)) throw e;
    console.error(`score: ${e.message}`);
    process.exit(65);
  },
);
const scored = admitted.flatMap((a) => (a.kind === "scored" ? [a] : []));
const excluded = admitted.flatMap((a) => (a.kind === "excluded" ? [a] : []));

console.log(`lock ${manifest.lock} sha256 ${lockSha256}; engine ${ENGINE_VERSION}`);
console.log(
  pins
    ? `held-out: the declared set of ${pins.size} windows, the declared lock, every truth file the declared one (declaration handcounts/held-out.json sha256 ${declarationSha256})`
    : "dev: no declared held-out window, so no held-out pins",
);
for (const [feed, spec] of specs) console.log(`  ${feed}: spec ${spec.hash}, tolerance ${matchMsOf(spec.spec)} ms`);
for (const [name, t] of truths) console.log(`  truth ${name}: ${t.file} sha256 ${t.sha256}\n    ${anchorsOf(t.hand)}`);
for (const x of excluded) console.log(`  excluded ${x.name}: ${x.why} (not scored: counted against the minimums)`);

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
    `  minimums: ${scores.length} scored windows (≥ ${MIN_WINDOWS}; ${excluded.length} excluded), ${v.pooled.vehicles} vehicles (≥ ${MIN_VEHICLES})${v.underpowered ? ": UNDERPOWERED" : ""}`,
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
