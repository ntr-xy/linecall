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

import {
  checkEngineIdentity,
  detectionRecipeHash,
  formatSource,
  SourceLocatorJson,
  type EncodedSpec,
  type Reading,
  type Spec,
} from "@parallax/core";
import { z } from "zod";
import { firstSampled, sampledCount } from "./decode";
import { LineCrossing, type CountCensus, type TrackerExperiment } from "./line-crossing";
import type { MetricResult } from "./pipeline";
import { framesIn } from "./segment";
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
  /**
   * The reading the dump was made with: its spec's hash, the count of the dump's rows under that spec (the reading's
   * value when the reading is ok; a window whose view does not match is counted too) and its evidence root.
   */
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

/**
 * Why a window's dump cannot be scored as the count of its reading under `encoded` (TRACKER-DECISIONS.md, the scorer as
 * amended on 2026-12-05); empty if it can. The reading must have footage (a feed failure has no dump); the dump must
 * have been made under that very spec, of the reading's stream, window, first segment and evidence root, by engine
 * `engineVersion` running the spec's pins and the reading's engine; at the spec's fps and sampling, its first sampled
 * frame the one its first PDT gives and its frame count the reading's segments' sampled frames; and for an ok reading,
 * its count the reading's value. (Its detection recipe is replay()'s check.)
 */
export function dumpIssues(
  header: DumpHeader,
  reading: Reading,
  encoded: EncodedSpec,
  engineVersion: string,
): string[] {
  const spec = encoded.spec;
  const issues: string[] = [];
  if (reading.status !== "ok" && reading.status !== "view_mismatch")
    return [`the reading is ${reading.status}: a feed failure has no footage to count`];
  if (header.reading.spec !== encoded.hash)
    issues.push(`its reading was made under spec ${header.reading.spec}, not ${encoded.hash}`);
  if (formatSource(header.source) !== formatSource(reading.source))
    issues.push(`it is of ${formatSource(header.source)}, the reading of ${formatSource(reading.source)}`);
  if (header.startMs !== reading.window.startMs)
    issues.push(`its window starts at ${header.startMs}, the reading's at ${reading.window.startMs}`);
  if (header.firstPdtMs !== reading.segments[0]!.pdtMs)
    issues.push(`its first PDT is ${header.firstPdtMs}, the reading's first segment's ${reading.segments[0]!.pdtMs}`);
  if (header.reading.evidenceRoot !== reading.evidenceRoot) issues.push("its evidence root is not the reading's");
  if (header.engine.version !== engineVersion)
    issues.push(`it was made by engine ${header.engine.version}, not ${engineVersion}`);
  try {
    checkEngineIdentity(header.engine, spec);
  } catch (e) {
    issues.push(`its engine does not run the spec's pins: ${(e as Error).message}`);
  }
  if (!Bun.deepEquals(header.engine, reading.engine, true)) issues.push("its engine is not the reading's");
  if (header.fps !== spec.source.rung.fps) issues.push(`its fps ${header.fps} is not the spec's`);
  if (header.sampleEvery !== spec.decode.sampleEvery)
    issues.push(`it samples every ${header.sampleEvery}, not the spec's`);
  const first = firstSampled(header.firstPdtMs, header.fps, header.sampleEvery);
  if (header.firstSampled !== first)
    issues.push(`its first sampled frame is ${header.firstSampled}; its first PDT gives ${first}`);
  const frames = reading.segments.reduce((n, s) => n + framesIn(s.durMs, header.fps), 0);
  const sampled = sampledCount(frames, first, header.sampleEvery);
  if (header.frames !== sampled)
    issues.push(`it holds ${header.frames} sampled frames; the reading's segments ${sampled}`);
  if (reading.status === "ok" && header.reading.value !== reading.value)
    issues.push(`its count is ${header.reading.value}, the reading's value ${reading.value}`);
  return issues;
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
 * A maximum matching of events to hand-counted crossings within matchMs, in time order: each event, earliest first,
 * takes the earliest unpaired crossing within matchMs. With one tolerance for every event this is a maximum matching
 * (the events' windows are ordered by both ends, so taking the earliest reachable crossing never blocks a later event
 * that a different choice would have served). Returns the crossing each paired event takes.
 */
function matchInTime(
  events: readonly { tMs: number; i: number }[],
  truth: readonly { tMs: number; i: number }[],
  matchMs: number,
): Map<number, number> {
  const byTime = <T extends { tMs: number; i: number }>(xs: readonly T[]) =>
    [...xs].sort((a, b) => a.tMs - b.tMs || a.i - b.i);
  const es = byTime(events);
  const ts = byTime(truth);
  const pairs = new Map<number, number>();
  let j = 0;
  for (const e of es) {
    while (j < ts.length && ts[j]!.tMs < e.tMs - matchMs) j++; // too early for this event and every later one
    if (j < ts.length && ts[j]!.tMs <= e.tMs + matchMs) pairs.set(e.i, ts[j++]!.i);
  }
  return pairs;
}

type Timed = { tMs: number; dir: 1 | -1; i: number };

/**
 * Grow a matching of events to crossings (event index → crossing index, every pair within matchMs) that pairs none
 * across directions to a maximum one, whatever the directions, that pairs as few across directions as any maximum
 * matching can. Successive cheapest augmenting paths, a pair across directions costing 1 and one within a direction
 * 0: the start costs 0, so it is the cheapest matching of its size, and each augmentation along a cheapest path from
 * an unpaired event to an unpaired crossing (Bellman-Ford over the residual graph: forward along unpaired edges,
 * backward along paired ones at minus their cost) keeps the matching the cheapest of its size. An augmentation
 * re-pairs events along the path but never unpairs one, nor a crossing; it stops when no augmenting path is left, at
 * a maximum matching. Ties: events and crossings in time order, the earliest unpaired crossing among the cheapest.
 * `events` and `truth` are indexed by `i`.
 */
function augmentToMaximum(
  events: readonly Timed[],
  truth: readonly Timed[],
  matchMs: number,
  start: ReadonlyMap<number, number>,
): Map<number, number> {
  const byTime = (a: Timed, b: Timed) => a.tMs - b.tMs || a.i - b.i;
  const order = [...events].sort(byTime);
  const crossings = [...truth].sort(byTime);
  const reach = new Map(
    order.map((e) => [e.i, crossings.filter((t) => Math.abs(t.tMs - e.tMs) <= matchMs).map((t) => t.i)] as const),
  );
  const cost = (e: number, t: number) => (events[e]!.dir === truth[t]!.dir ? 0 : 1);
  const crossingOf = new Map(start);
  const eventOf = new Map<number, number>([...start].map(([e, t]) => [t, e]));
  for (;;) {
    // The cheapest residual path to each event (an unpaired one is a start, at 0) and to each crossing.
    const toEvent = events.map((e) => (crossingOf.has(e.i) ? Infinity : 0));
    const toCrossing = truth.map(() => Infinity);
    const via = truth.map(() => -1);
    for (let changed = true, rounds = 0; changed; rounds++) {
      if (rounds > events.length + truth.length)
        throw new Error("augmentToMaximum: a negative cycle (the matching was not the cheapest of its size)");
      changed = false;
      for (const { i: e } of order) {
        if (toEvent[e] === Infinity) continue;
        for (const t of reach.get(e)!) {
          if (crossingOf.get(e) === t) continue;
          const c = toEvent[e]! + cost(e, t);
          if (c < toCrossing[t]!) {
            toCrossing[t] = c;
            via[t] = e;
            changed = true;
          }
        }
      }
      for (const { i: t } of crossings) {
        const e = eventOf.get(t);
        if (e === undefined || toCrossing[t] === Infinity) continue;
        const c = toCrossing[t]! - cost(e, t);
        if (c < toEvent[e]!) {
          toEvent[e] = c;
          changed = true;
        }
      }
    }
    let target: number | undefined;
    for (const { i: t } of crossings)
      if (!eventOf.has(t) && toCrossing[t]! < (target === undefined ? Infinity : toCrossing[target]!)) target = t;
    if (target === undefined) return crossingOf;
    for (let t = target; ;) {
      const e = via[t]!;
      const previous = crossingOf.get(e);
      crossingOf.set(e, t);
      eventOf.set(t, e);
      if (previous === undefined) break;
      t = previous;
    }
  }
}

/**
 * The differences between counted events and the hand count (TRACKER-DECISIONS.md, the scorer as amended on
 * 2026-12-05, its wrong directions as amended on 2026-12-06). The direction matching is a maximum matching within
 * matchMs per direction (matchInTime); the gate matching grows it to a maximum matching of all events to all crossings
 * regardless of direction, pairing as few across directions as any maximum matching can (augmentToMaximum). The gate
 * matching's unpaired events are `extra`s and its unpaired crossings `miss`es (these gate); the events it pairs with a
 * crossing of the other direction are `wrong_direction`s (reported, not gating), at the event's time and direction.
 * Ordered by time, then direction.
 */
export function compareToTruth(
  events: readonly { tMs: number; dir: 1 | -1 }[],
  truth: readonly TruthEvent[],
  matchMs: number,
): ScoreError[] {
  const ev = events.map((e, i) => ({ tMs: e.tMs, dir: e.dir, i }));
  const tr = truth.map((t, i) => ({ tMs: t.tMs, dir: t.dir, i }));
  const direction = new Map<number, number>();
  for (const dir of [1, -1] as const)
    for (const [e, t] of matchInTime(
      ev.filter((e) => e.dir === dir),
      tr.filter((t) => t.dir === dir),
      matchMs,
    ))
      direction.set(e, t);
  const gate = augmentToMaximum(ev, tr, matchMs, direction);
  const pairedT = new Set(gate.values());
  const errors: ScoreError[] = [
    ...ev.flatMap((e): ScoreError[] => {
      const t = gate.get(e.i);
      if (t === undefined) return [{ kind: "extra", tMs: e.tMs, dir: e.dir }];
      return tr[t]!.dir === e.dir ? [] : [{ kind: "wrong_direction", tMs: e.tMs, dir: e.dir }];
    }),
    ...tr.filter((t) => !pairedT.has(t.i)).map((t) => ({ kind: "miss" as const, tMs: t.tMs, dir: t.dir })),
  ];
  return errors.sort((a, b) => a.tMs - b.tMs || a.dir - b.dir);
}

/** One scored window: the engine's count, the hand count, and their differences (compareToTruth). */
export type WindowScore = { window: string; value: number; hand: number; errors: ScoreError[] };

/** The protocol's minimums (architecture §12): below either, a verdict is underpowered and no accuracy claim. */
export const MIN_WINDOWS = 6;
export const MIN_VEHICLES = 250;

/**
 * The pass rule (architecture §12, pre-declared before held-out truth is unsealed): every window's count is within
 * ±1 of its hand count, and the pooled misses and extras (doubles and false positives) are at most 2% of the
 * hand-counted vehicles over all scored windows. Wrong directions are reported and do not gate. Fewer than MIN_WINDOWS
 * windows or MIN_VEHICLES hand-counted vehicles mark the verdict underpowered (it is still computed).
 */
export function verdictOf(windows: readonly WindowScore[]): {
  pass: boolean;
  underpowered: boolean;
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
    underpowered: windows.length < MIN_WINDOWS || vehicles < MIN_VEHICLES,
    windows: ws,
    pooled,
    wrongDirections: all.length - errors,
  };
}
