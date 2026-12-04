// Detection dumps and the replay harness.
//
// A dump (scripts/dump-detections.ts) records, for one window, every candidate the detector produced before NMS on
// every sampled frame, exactly as a read sees them. Replaying a dump runs the engine's own NMS (suppress) and
// metric (LineCrossing) with any parameters, so a configuration of (pixels and model: which dump; NMS: nms and
// contain; tracker: kind and parameters) is scored in seconds, without inference. The same harness scores held-out
// windows from their dumps against their hand counts (scripts/score.ts).

import type { Spec } from "@parallax/core";
import { z } from "zod";
import { LineCrossing, type CountCensus, type TrackerExperiment } from "./line-crossing";
import type { MetricResult } from "./pipeline";
import { suppress } from "./yolox";

const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/);
const nat = z.int().min(0);

export const DumpHeader = z.strictObject({
  spec: sha256Hex,
  model: sha256Hex,
  startMs: nat,
  firstPdtMs: nat,
  fps: z.int().min(1),
  firstSampled: nat,
  sampleEvery: z.int().min(1),
  frames: nat,
  engine: z.strictObject({ version: z.string(), ort: z.string(), ffmpeg: z.string(), modelSha256: sha256Hex }),
  platform: z.string(),
  reading: z.strictObject({ value: nat, evidenceRoot: sha256Hex }),
});
export type DumpHeader = z.infer<typeof DumpHeader>;
/** One sampled frame: candidates [x1, y1, x2, y2, cls, score] in anchor order. */
const DumpRow = z.strictObject({
  f: nat,
  c: z.array(z.tuple([z.int(), z.int(), z.int(), z.int(), nat, z.number()])),
});
export type DumpRow = z.infer<typeof DumpRow>;
export type Dump = { header: DumpHeader; rows: DumpRow[]; sha256: string };

/** Read a gzip-compressed dump; its sha256 is over the compressed bytes as stored. */
export async function loadDump(path: string): Promise<Dump> {
  const bytes = await Bun.file(path).bytes();
  const text = new TextDecoder().decode(Bun.gunzipSync(bytes));
  const [first, ...rest] = text.trimEnd().split("\n");
  const header = DumpHeader.parse(JSON.parse(first!));
  const rows = rest.map((l) => DumpRow.parse(JSON.parse(l)));
  if (rows.length !== header.frames) throw new Error(`${path}: ${rows.length} rows, header says ${header.frames}`);
  return { header, rows, sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex") };
}

type LineCrossingSpec = Extract<Spec["metric"], { kind: "line_crossing" }>;

/** What a replay varies; everything else (geometry, line, band, window) comes from the spec. */
export type ReplayConfig = {
  nms: number;
  contain: number;
  tracker: LineCrossingSpec["tracker"];
};

/** A spec's own replay configuration. */
export function configOf(spec: Spec): ReplayConfig {
  if (spec.metric.kind !== "line_crossing") throw new Error("replay scores line_crossing specs");
  return { nms: spec.detector.nms, contain: spec.detector.contain, tracker: spec.metric.tracker };
}

/** The spec's NMS and metric over a dump: the same calls, in the same order, a read makes. */
export function replay(
  dump: Dump,
  spec: Spec,
  config: ReplayConfig = configOf(spec),
  experiment: TrackerExperiment = {},
): MetricResult & { joins: string[]; counts: CountCensus } {
  const { header } = dump;
  if (spec.metric.kind !== "line_crossing") throw new Error("replay scores line_crossing specs");
  const lc = new LineCrossing(
    { ...spec.metric, tracker: config.tracker },
    { w: spec.source.rung.width, h: spec.source.rung.height },
    { offsetMs: header.firstPdtMs - header.startMs, fps: header.fps, lengthMs: spec.window.lengthS * 1000 },
    experiment,
  );
  dump.rows.forEach((r, step) => {
    const cands = r.c.map(([x1, y1, x2, y2, cls, score]) => ({ score, det: { box: [x1, y1, x2, y2] as const, cls } }));
    lc.observe({ step, frame: r.f, detections: suppress(cands, config.nms, config.contain) });
  });
  return { ...lc.finish(), joins: lc.joinCensus(), counts: lc.countCensus() };
}

// ---------------------------------------------------------------------------------------------------------------
// Scoring against a hand count

/** A hand-counted crossing: time from window start (ms) and direction (+1 toward the camera / down, −1 up). */
export type TruthEvent = { tMs: number; dir: 1 | -1 };
export type ScoreError = { kind: "miss" | "extra" | "wrong_direction"; tMs: number; dir: 1 | -1 };

/** Events within this many ms of a hand-counted crossing are taken to be it (one 10 fps sample is 100 ms). */
export const MATCH_MS = 350;

/**
 * The differences between counted events and the hand count: each event is matched to the nearest unmatched hand
 * event in the same direction within MATCH_MS (an `extra` otherwise, or a `wrong_direction` if an unmatched hand
 * event of the other direction is within MATCH_MS); unmatched hand events are `miss`es. Ordered by time.
 */
export function compareToTruth(
  events: readonly { tMs: number; dir: 1 | -1 }[],
  truth: readonly TruthEvent[],
): ScoreError[] {
  const used = new Set<number>();
  const errors: ScoreError[] = [];
  const nearest = (e: { tMs: number }, ok: (t: TruthEvent) => boolean) => {
    let best = -1;
    truth.forEach((t, i) => {
      if (used.has(i) || !ok(t) || Math.abs(t.tMs - e.tMs) > MATCH_MS) return;
      if (best < 0 || Math.abs(t.tMs - e.tMs) < Math.abs(truth[best]!.tMs - e.tMs)) best = i;
    });
    return best;
  };
  const unmatched: { tMs: number; dir: 1 | -1 }[] = [];
  for (const e of events) {
    const i = nearest(e, (t) => t.dir === e.dir);
    if (i >= 0) used.add(i);
    else unmatched.push(e);
  }
  for (const e of unmatched) {
    const i = nearest(e, (t) => t.dir !== e.dir);
    if (i >= 0) used.add(i);
    errors.push({ kind: i >= 0 ? "wrong_direction" : "extra", tMs: e.tMs, dir: e.dir });
  }
  truth.forEach((t, i) => {
    if (!used.has(i)) errors.push({ kind: "miss", tMs: t.tMs, dir: t.dir });
  });
  return errors.sort((a, b) => a.tMs - b.tMs || a.dir - b.dir);
}
