// Detection dumps and the replay harness.
//
// A dump (scripts/dump-detections.ts) records, for one window, every candidate the detector produced before NMS on
// every sampled frame, exactly as a read sees them. Replaying a dump runs the engine's own NMS (suppress) and
// metric (LineCrossing) with any parameters, so a configuration of (pixels and model: which dump; NMS: nms and
// contain; tracker: kind and parameters) is scored in seconds, without inference. The same harness scores held-out
// windows from their dumps against their hand counts (scripts/score.ts).
//
// A dump is keyed by the detection recipe of the spec it was made under (core detectionRecipe: the source's platform
// and rung, window, decode, and the detector without its suppression): its rows are the same under every spec with
// that recipe, so it replays under any of them. Its footage is pinned by the reading's evidence root.

import { detectionRecipeHash, SourceLocatorJson, type EncodedSpec, type Spec } from "@parallax/core";
import { z } from "zod";
import { LineCrossing, type CountCensus, type TrackerExperiment } from "./line-crossing";
import type { MetricResult } from "./pipeline";
import { suppress } from "./yolox";

const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/);
const nat = z.int().min(0);

export const DumpHeader = z.strictObject({
  /** detectionRecipeHash of the spec the dump was made under. */
  recipe: sha256Hex,
  /** The stream the window was read from. */
  source: SourceLocatorJson,
  startMs: nat,
  firstPdtMs: nat,
  fps: z.int().min(1),
  firstSampled: nat,
  sampleEvery: z.int().min(1),
  frames: nat,
  engine: z.strictObject({ version: z.string(), ort: z.string(), ffmpeg: z.string(), modelSha256: sha256Hex }),
  platform: z.string(),
  /** The reading the dump was made with: its spec's hash, its value and its evidence root. */
  reading: z.strictObject({ spec: sha256Hex, value: nat, evidenceRoot: sha256Hex }),
});
export type DumpHeader = z.output<typeof DumpHeader>;
/** One sampled frame: candidates [x1, y1, x2, y2, cls, score] in anchor order. */
const DumpRow = z.strictObject({
  f: nat,
  c: z.array(z.tuple([z.int(), z.int(), z.int(), z.int(), nat, z.number()])),
});
export type DumpRow = z.infer<typeof DumpRow>;
/**
 * sha256: over the compressed bytes as stored. rowsSha256: over the uncompressed rows (every line after the header,
 * each ending in "\n"), the detections themselves: a dump regenerated with another header keeps it.
 */
export type Dump = { header: DumpHeader; rows: DumpRow[]; sha256: string; rowsSha256: string };

const sha256Of = (b: Uint8Array | string) => new Bun.CryptoHasher("sha256").update(b).digest("hex");

/** Read a gzip-compressed dump. */
export async function loadDump(path: string): Promise<Dump> {
  const bytes = await Bun.file(path).bytes();
  const text = new TextDecoder().decode(Bun.gunzipSync(bytes));
  const end = text.indexOf("\n");
  if (end < 0 || !text.endsWith("\n")) throw new Error(`${path}: not newline-terminated JSONL`);
  const header = DumpHeader.parse(JSON.parse(text.slice(0, end)));
  const body = text.slice(end + 1);
  const rows =
    body === ""
      ? []
      : body
          .slice(0, -1)
          .split("\n")
          .map((l) => DumpRow.parse(JSON.parse(l)));
  if (rows.length !== header.frames) throw new Error(`${path}: ${rows.length} rows, header says ${header.frames}`);
  return { header, rows, sha256: sha256Of(bytes), rowsSha256: sha256Of(body) };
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

/**
 * The spec's NMS and metric over a dump: the same calls, in the same order, a read makes. The dump must have been made
 * under this spec's detection recipe. Under the very spec its reading was made with, replayed with that spec's own
 * configuration and no experiment, it must give the value the reading gave.
 */
export function replay(
  dump: Dump,
  encoded: EncodedSpec,
  config: ReplayConfig = configOf(encoded.spec),
  experiment: TrackerExperiment = {},
): MetricResult & { joins: string[]; counts: CountCensus } {
  const { header } = dump;
  const spec = encoded.spec;
  if (spec.metric.kind !== "line_crossing") throw new Error("replay scores line_crossing specs");
  const recipe = detectionRecipeHash(spec);
  if (header.recipe !== recipe)
    throw new Error(
      `the dump was not made under the detection recipe of spec ${encoded.hash}: its recipe is ${header.recipe}, not ${recipe}`,
    );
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
  const result = lc.finish();
  if (
    header.reading.spec === encoded.hash &&
    !experiment.joinPolicy &&
    Bun.deepEquals(config, configOf(spec)) &&
    result.value !== header.reading.value
  )
    throw new Error(
      `the dump's reading gave ${header.reading.value}; replaying it under its own spec gives ${result.value} (a stale dump, or the replay is not the engine)`,
    );
  return { ...result, joins: lc.joinCensus(), counts: lc.countCensus() };
}

// ---------------------------------------------------------------------------------------------------------------
// Scoring against a hand count

/** A hand-counted crossing: time from window start (ms) and direction (+1 toward the camera / down, −1 up). */
export type TruthEvent = { tMs: number; dir: 1 | -1 };
export type ScoreError = { kind: "miss" | "extra" | "wrong_direction"; tMs: number; dir: 1 | -1 };

/**
 * How far (ms) a counted event may be from the hand-counted crossing it is taken to be, for a spec: the worst-case
 * timing error of a count the tracker times without interpolation, plus the hand count's resolution.
 *
 * A count is timed at the interpolated zero crossing of the counting track's anchor when the track itself crossed the
 * line; a join-timed count (an opposite_side join, or a band join whose track never crosses the line itself) is timed
 * at the sample that counts it. The vehicle was last seen on its old side by the parent track, which may have been
 * lost for up to maxAgeSamples samples before the birth; the joining track then counts at the birth (opposite_side)
 * or, for a vehicle that clears the band within one sample, at the next sample (band). So the true crossing lies at
 * most (maxAgeSamples + 1) sample intervals before the count. The hand count times a crossing at a source frame: one
 * more frame. With the primary spec (maxAgeSamples 4, sampleEvery 3, 30 fps):
 * ceil(((4 + 1) · 3 + 1) · 1000 / 30) = ceil(533.3) = 534 ms. A vehicle that dwells inside the band for more than a
 * sample is not covered: its count is late by the dwell.
 */
export function matchMsOf(spec: Spec): number {
  if (spec.metric.kind !== "line_crossing") throw new Error("replay scores line_crossing specs");
  const { maxAgeSamples } = spec.metric.tracker;
  const frames = (maxAgeSamples + 1) * spec.decode.sampleEvery + 1;
  return Math.ceil((frames * 1000) / spec.source.rung.fps);
}

/**
 * Pair events with hand-counted crossings within matchMs, as many as possible, in time order: each event, earliest
 * first, takes the earliest unpaired crossing within matchMs. With one tolerance for every event this is a maximum
 * matching (the events' windows are ordered by both ends, so taking the earliest reachable crossing never blocks a
 * later event that a different choice would have served). Returns the paired indices of each list.
 */
function matchInTime(
  events: readonly { tMs: number; i: number }[],
  truth: readonly { tMs: number; i: number }[],
  matchMs: number,
): { e: Set<number>; t: Set<number> } {
  const byTime = <T extends { tMs: number; i: number }>(xs: readonly T[]) =>
    [...xs].sort((a, b) => a.tMs - b.tMs || a.i - b.i);
  const es = byTime(events);
  const ts = byTime(truth);
  const paired = { e: new Set<number>(), t: new Set<number>() };
  let j = 0;
  for (const e of es) {
    while (j < ts.length && ts[j]!.tMs < e.tMs - matchMs) j++; // too early for this event and every later one
    if (j < ts.length && ts[j]!.tMs <= e.tMs + matchMs) {
      paired.e.add(e.i);
      paired.t.add(ts[j]!.i);
      j++;
    }
  }
  return paired;
}

/**
 * The differences between counted events and the hand count. Per direction, events and hand-counted crossings are
 * paired by a maximum matching within matchMs (matchInTime). Unpaired events are then matched the same way against
 * the unpaired crossings of the other direction: such a pair is a `wrong_direction` (at the event's time and
 * direction). Remaining events are `extra`s and remaining crossings `miss`es. Ordered by time, then direction.
 */
export function compareToTruth(
  events: readonly { tMs: number; dir: 1 | -1 }[],
  truth: readonly TruthEvent[],
  matchMs: number,
): ScoreError[] {
  const ev = events.map((e, i) => ({ tMs: e.tMs, dir: e.dir, i }));
  const tr = truth.map((t, i) => ({ tMs: t.tMs, dir: t.dir, i }));
  const pairedE = new Set<number>();
  const pairedT = new Set<number>();
  const wrong = new Set<number>();
  for (const cross of [false, true])
    for (const dir of [1, -1] as const) {
      const p = matchInTime(
        ev.filter((e) => e.dir === dir && !pairedE.has(e.i)),
        tr.filter((t) => (cross ? t.dir !== dir : t.dir === dir) && !pairedT.has(t.i)),
        matchMs,
      );
      for (const i of p.e) {
        pairedE.add(i);
        if (cross) wrong.add(i);
      }
      for (const i of p.t) pairedT.add(i);
    }
  const errors: ScoreError[] = [
    ...ev
      .filter((e) => wrong.has(e.i) || !pairedE.has(e.i))
      .map((e) => ({
        kind: wrong.has(e.i) ? ("wrong_direction" as const) : ("extra" as const),
        tMs: e.tMs,
        dir: e.dir,
      })),
    ...tr.filter((t) => !pairedT.has(t.i)).map((t) => ({ kind: "miss" as const, tMs: t.tMs, dir: t.dir })),
  ];
  return errors.sort((a, b) => a.tMs - b.tMs || a.dir - b.dir);
}

/** One scored window: the engine's count, the hand count, and their differences (compareToTruth). */
export type WindowScore = { window: string; value: number; hand: number; errors: ScoreError[] };

/**
 * The pass rule (architecture §12, pre-declared before held-out truth is unsealed): every window's count is within
 * ±1 of its hand count, and the pooled misses and extras (doubles and false positives) are at most 2% of the
 * hand-counted vehicles over all scored windows. Wrong directions are reported and do not gate.
 */
export function verdictOf(windows: readonly WindowScore[]): {
  pass: boolean;
  windows: { window: string; value: number; hand: number; pass: boolean }[];
  pooled: { errors: number; vehicles: number; pass: boolean };
  wrongDirections: number;
} {
  const ws = windows.map(({ window, value, hand }) => ({ window, value, hand, pass: Math.abs(value - hand) <= 1 }));
  const all = windows.flatMap((w) => w.errors);
  const errors = all.filter((e) => e.kind !== "wrong_direction").length;
  const vehicles = windows.reduce((n, w) => n + w.hand, 0);
  const pooled = { errors, vehicles, pass: vehicles > 0 && 100 * errors <= 2 * vehicles };
  return {
    pass: pooled.pass && ws.every((w) => w.pass),
    windows: ws,
    pooled,
    wrongDirections: all.length - errors,
  };
}
