// LineCrossing: vehicles crossing a counting line, by a deterministic greedy IoU tracker with a hysteresis band.
//
// A side of the line is only known when an anchor (bottom-centre of a box) is outside a band around the line. A
// vehicle counts once, when its known side flips while the anchor projects inside the line segment, so it must be
// seen on one side and then the other: jitter inside the band never counts. The crossing is timed at the
// interpolated zero crossing of the anchor's signed distance, and counts iff that time falls in [start, end) of the
// window (architecture §3.3). Sampling is anchored on the stream's absolute frame number (decode.ts), so readings of
// adjacent windows see the same frames of shared footage and agree on which side of a boundary a crossing falls.
//
// Tracks and vehicles. greedy_iou_v1: every track is its own vehicle. greedy_iou_v2 (side-ambiguity joins,
// architecture §12 as amended in TRACKER-DECISIONS.md): a track born from an unmatched detection that overlaps a live
// or recently lost (≤ maxAgeSamples) track's last box by IoU ≥ iouMin or containment ≥ contain joins that track's
// vehicle only when its own position cannot separate it from the vehicle: its anchor is inside the band (`band`), or
// on the opposite side of the line from the vehicle's known side (`opposite_side`). A vehicle has one side and one
// counted flag, so a re-boxed vehicle next to the line counts once, in its direction. Known costs: same-side whole/part
// doubles remain; an opposite-side join counts at the birth frame (no interpolation); a distinct oncoming vehicle born
// across the line overlapping another merges with it; a parent of unknown side takes no birth outside the band.
// Every join is reported with its reason (diagnostics) so its effect can be audited per run.
//
// All arithmetic is exact: boxes are integer frame units, distances are compared as integer cross products in
// pixel-proportional ("square") units, and the crossing time is a rational floored to whole ms.

import type { Spec } from "@parallax/core";
import { compareFractions, containedAtLeast, containment, iou, iouAtLeast, type Box } from "./geometry";
import type { Detection, FrameClock, Metric, MetricResult, Sample } from "./pipeline";

type LineCrossingSpec = Extract<Spec["metric"], { kind: "line_crossing" }>;
export type Side = -1 | 0 | 1;

/** An exact frame position num / den (den > 0). */
type FramePos = { num: bigint; den: bigint };

/** One vehicle, followed by one or more tracks (several only under greedy_iou_v2). */
type Vehicle = { side: Side; counted: boolean };

type Track = {
  id: number;
  box: Box;
  lastStep: number;
  vehicle: Vehicle;
  /** Last observation's signed cross product and frame, to time the next zero crossing. */
  prev: { cross: bigint; frame: number } | null;
  /** Where the anchor last crossed the line itself. */
  zero: FramePos | null;
};

type Event = { tMs: number; track: number; dir: 1 | -1; cls: number };

/** Why a birth joined a vehicle: its anchor was inside the band, or across the line from the vehicle's side. */
export type JoinReason = "band" | "opposite_side";

/** A join greedy_iou_v2 would make, as an experimental join policy sees it. */
export type JoinCandidate = {
  /** Side of the line the new detection's own anchor is on (0: inside the band). */
  birthSide: Side;
  /** The vehicle it would join: its current known side and whether it has counted. */
  vehicleSide: Side;
  vehicleCounted: boolean;
  /** The anchor's signed distance from the line, 1e-4 of frame height (positive: below a left-to-right line). */
  distance: number;
};

/**
 * Experiments only (scripts/evaluate.ts replays candidate tracker rules over detection dumps): a policy that may veto
 * a greedy_iou_v2 join. A read never sets one; the spec alone decides the tracker.
 */
export type TrackerExperiment = { joinPolicy?: (c: JoinCandidate) => boolean };

export class LineCrossing implements Metric {
  private tracks: Track[] = [];
  private nextId = 1;
  private readonly events: Event[] = [];
  /** greedy_iou_v2 joins: the sample's frame, the tracks, the reason, the joining anchor's cross product. */
  private readonly joins: { frame: number; track: number; parent: number; reason: JoinReason; cross: bigint }[] = [];
  // Line endpoints, doubled (so a box's bottom-centre is an integer) and scaled to square units:
  // x * frame width, y * frame height.
  private readonly px: bigint;
  private readonly py: bigint;
  private readonly dx: bigint;
  private readonly dy: bigint;
  private readonly w: bigint;
  private readonly h: bigint;
  private readonly lenSq: bigint;
  /** (band in the same doubled square units)² × |PQ|², to compare against cross² without a square root. */
  private readonly bandSqLenSq: bigint;

  constructor(
    private readonly spec: LineCrossingSpec,
    frame: { w: number; h: number },
    private readonly clock: FrameClock,
    private readonly experiment: TrackerExperiment = {},
  ) {
    const [x1, y1, x2, y2] = spec.line.map(BigInt) as [bigint, bigint, bigint, bigint];
    this.w = BigInt(frame.w);
    this.h = BigInt(frame.h);
    this.px = 2n * x1 * this.w;
    this.py = 2n * y1 * this.h;
    this.dx = 2n * (x2 - x1) * this.w;
    this.dy = 2n * (y2 - y1) * this.h;
    this.lenSq = this.dx * this.dx + this.dy * this.dy;
    const band = 2n * BigInt(spec.band) * this.h;
    this.bandSqLenSq = band * band * this.lenSq;
  }

  observe({ step, frame, detections }: Sample): void {
    const { iouMin, maxAgeSamples } = this.spec.tracker;
    this.tracks = this.tracks.filter((t) => step - t.lastStep <= maxAgeSamples);
    // Every live or recently lost track with its last box, before this sample updates any of them.
    const before = this.tracks.map((track) => ({ track, box: track.box }));

    // Greedy assignment: best IoU first; ties by track id, then detection order.
    const pairs: { t: number; d: number; v: { num: number; den: number } }[] = [];
    this.tracks.forEach((t, ti) =>
      detections.forEach((d, di) => {
        if (iouAtLeast(t.box, d.box, iouMin)) pairs.push({ t: ti, d: di, v: iou(t.box, d.box) });
      }),
    );
    pairs.sort((a, b) => compareFractions(b.v, a.v) || this.tracks[a.t]!.id - this.tracks[b.t]!.id || a.d - b.d);
    const usedT = new Set<number>();
    const usedD = new Set<number>();
    for (const { t, d } of pairs) {
      if (usedT.has(t) || usedD.has(d)) continue;
      usedT.add(t);
      usedD.add(d);
      this.update(this.tracks[t]!, detections[d]!, step, frame);
    }
    detections.forEach((d, di) => {
      if (usedD.has(di)) return;
      let parent = this.parentOf(d.box, before);
      let reason: JoinReason | null = null;
      if (parent) {
        const { cross, side } = this.anchorOf(d.box);
        const v = parent.vehicle;
        reason = side === 0 ? "band" : v.side !== 0 && side === -v.side ? "opposite_side" : null;
        const policy = this.experiment.joinPolicy;
        if (
          reason &&
          policy &&
          !policy({ birthSide: side, vehicleSide: v.side, vehicleCounted: v.counted, distance: this.distance(cross) })
        )
          reason = null;
        if (!reason) parent = null;
      }
      const t: Track = {
        id: this.nextId++,
        box: d.box,
        lastStep: step,
        vehicle: parent?.vehicle ?? { side: 0, counted: false },
        prev: null,
        zero: null,
      };
      this.tracks.push(t);
      const cross = this.update(t, d, step, frame);
      if (parent && reason) this.joins.push({ frame, track: t.id, parent: parent.id, reason, cross });
    });
  }

  /**
   * greedy_iou_v2: the track an unmatched detection overlaps, if any (whether it joins depends on its side, above).
   * Candidates are the tracks alive before this sample (live or lost ≤ maxAgeSamples), with the box they had then;
   * the detection must overlap it by IoU ≥ iouMin or containment ≥ contain. Best IoU wins, then containment, then the
   * lower track id. greedy_iou_v1 never joins.
   */
  private parentOf(box: Box, before: readonly { track: Track; box: Box }[]): Track | null {
    const tracker = this.spec.tracker;
    if (tracker.kind !== "greedy_iou_v2") return null;
    let best: { track: Track; v: { num: number; den: number }; c: { num: number; den: number } } | null = null;
    for (const b of before) {
      if (!iouAtLeast(b.box, box, tracker.iouMin) && !containedAtLeast(b.box, box, tracker.contain)) continue;
      const cand = { track: b.track, v: iou(b.box, box), c: containment(b.box, box) };
      if (
        !best ||
        compareFractions(cand.v, best.v) > 0 ||
        (compareFractions(cand.v, best.v) === 0 &&
          (compareFractions(cand.c, best.c) > 0 ||
            (compareFractions(cand.c, best.c) === 0 && cand.track.id < best.track.id)))
      )
        best = cand;
    }
    return best?.track ?? null;
  }

  /** The join census: one line per join (time from window start, distance of the anchor from the line). */
  diagnostics(): string[] {
    return this.joins.map(
      (j) =>
        `join ${j.reason} t=${this.timeMs({ num: BigInt(j.frame), den: 1n })}ms track ${j.track} -> ${j.parent} distance ${this.distance(j.cross)}`,
    );
  }

  /** A signed cross product as a distance from the line in 1e-4 of frame height (diagnostics only: rounded). */
  private distance(cross: bigint): number {
    return Math.round(Number(cross) / (Math.sqrt(Number(this.lenSq)) * 2 * Number(this.h)));
  }

  /** A box's anchor: its signed cross product and its side (0 inside the band). */
  private anchorOf(box: Box): { ax: bigint; ay: bigint; cross: bigint; side: Side } {
    // Anchor = bottom-centre, doubled: (x1 + x2, 2 * y2), in square units.
    const ax = BigInt(box[0] + box[2]) * this.w - this.px;
    const ay = 2n * BigInt(box[3]) * this.h - this.py;
    const cross = this.dx * ay - this.dy * ax; // > 0: right of P→Q in image coordinates (below a left-to-right line)
    const side: Side = cross * cross <= this.bandSqLenSq ? 0 : cross > 0n ? 1 : -1;
    return { ax, ay, cross, side };
  }

  finish(): MetricResult {
    const events = [...this.events].sort((a, b) => a.tMs - b.tMs || a.track - b.track);
    return { value: events.length, metric: { kind: "line_crossing", events } };
  }

  /** Observe a detection on a track; returns the anchor's signed cross product. */
  private update(t: Track, d: Detection, step: number, frame: number): bigint {
    t.box = d.box;
    t.lastStep = step;
    const { ax, ay, cross, side } = this.anchorOf(d.box);
    // The anchor reached the line since the last observation: it changed side, or (integer coordinates make this
    // possible) it lies exactly on the line, in which case the zero crossing is this frame. A start on the line was
    // already recorded as the previous observation's zero.
    if (t.prev && t.prev.cross !== 0n && (cross === 0n || t.prev.cross > 0n !== cross > 0n)) {
      // zero = prev.frame + (frame − prev.frame) · prev / (prev − cross)
      const den = t.prev.cross - cross;
      const num = BigInt(t.prev.frame) * den + BigInt(frame - t.prev.frame) * t.prev.cross;
      t.zero = den > 0n ? { num, den } : { num: -num, den: -den };
    }
    t.prev = { cross, frame };
    if (side === 0) return cross; // inside the band: keep the last known side
    const v = t.vehicle;
    if (v.side !== 0 && side !== v.side && !v.counted && this.withinSegment(ax, ay)) {
      v.counted = true;
      const tMs = this.timeMs(t.zero ?? { num: BigInt(frame), den: 1n });
      if (tMs >= 0 && tMs < this.clock.lengthMs) this.events.push({ tMs, track: t.id, dir: side, cls: d.cls });
    }
    v.side = side;
    return cross;
  }

  /** Does the anchor (relative to P) project onto the segment P..Q? */
  private withinSegment(ax: bigint, ay: bigint): boolean {
    const dot = ax * this.dx + ay * this.dy;
    return dot >= 0n && dot <= this.lenSq;
  }

  /** floor(offsetMs + frame · 1000 / fps) for an exact frame position. */
  private timeMs(f: FramePos): number {
    const fps = BigInt(this.clock.fps);
    const n = BigInt(this.clock.offsetMs) * fps * f.den + f.num * 1000n;
    const d = fps * f.den;
    const q = n / d;
    return Number(n % d !== 0n && n < 0n ? q - 1n : q);
  }
}
