// The reading engine: one spec, one window, one Reading.
//
// Engine.create() checks that this machine runs the spec as pinned (ffmpeg major.minor, ORT version and native
// binaries, model sha256, supported kinds, view blobs) and that its identity runs the spec's pins (core's
// checkEngineIdentity), and refuses otherwise, so nothing fails after a long run. read() then runs the pipeline of
// pipeline.ts on a window of a source's stream and returns a Reading of that stream that passed ReadingV2 and
// checkReading. Only FeedDown and FootageMissing (positive evidence about the feed,
// errors.ts) and a view mismatch become failed Readings; every other failure throws and produces no Reading.
//
// Failed feed readings carry no segments, whether the failure surfaced while planning or while fetching: their
// evidence is the empty root, so two verifiers that reached the same conclusion at different moments (with the DVR
// window, and so the available segments, sliding in between) commit to the same reading.

import {
  checkEngineIdentity,
  checkReading,
  evidenceRoot,
  ReadingV2,
  toHex,
  trackingRange,
  viewMatches,
  type EncodedSpec,
  type Reading,
  type SourceLocator,
} from "@parallax/core";
import { loadModelManifest, modelPath } from "@parallax/core/models";
import { join } from "node:path";
import pkg from "../package.json" with { type: "json" };
import { Deadline, READ_BUDGET_MS } from "./deadline";
import { FfmpegDecoder, firstSampled, sampledCount } from "./decode";
import { EngineRefusal, FeedDown, FootageMissing } from "./errors";
import { viewport } from "./geometry";
import { LineCrossing } from "./line-crossing";
import { ORT_VERSION } from "./ort";
import type { Decoder, Detector, FrameClock, Metric, SegmentSource, ViewCheck } from "./pipeline";
import { framesIn, type FetchedSegment } from "./segment";
import { IdentityAndAim } from "./view";
import { iso } from "./window";
import { OrtYolox } from "./yolox";

const DEFAULT_SELF_TEST = join(import.meta.dir, "../../../vectors/mpegts/boston-4849211-itag95-whole.mpegts");
const DEFAULT_BLOBS = join(import.meta.dir, "../../../specs/blobs");

/** Semver of this engine (the TypeScript engine; the Rust port will carry its own). */
export const ENGINE_VERSION: string = pkg.version;

export type EngineOptions = {
  /** Directory holding models/manifest.json and the model files. */
  modelsDir: string;
  ffmpeg?: string;
  /** The decode self-test segment (decode.ts DECODE_SELF_TEST); defaults to the repository's vector. */
  decodeSelfTest?: string;
  /** Directory holding the view blobs, each named <sha256>.bin (view.ts); defaults to the repository's specs/blobs. */
  blobsDir?: string;
  log?: (line: string) => void;
};

/** The stages an engine runs, and the identity it reports. */
export type EngineParts = {
  decoder: Decoder;
  detector: Detector;
  viewCheck: ViewCheck;
  identity: Reading["engine"];
  log?: (line: string) => void;
};

type OkOutcome = Pick<Extract<Reading, { status: "ok" }>, "status" | "value" | "view" | "metric">;
type MismatchOutcome = Pick<Extract<Reading, { status: "view_mismatch" }>, "status" | "view">;

export class Engine {
  private readonly log: (line: string) => void;

  private constructor(
    readonly spec: EncodedSpec,
    private readonly parts: EngineParts,
  ) {
    this.log = parts.log ?? (() => {});
  }

  static async create(spec: EncodedSpec, opts: EngineOptions): Promise<Engine> {
    return Engine.assemble(spec, await Engine.parts(spec, opts));
  }

  /** The stages the spec pins, built and checked against this machine (refusals as in create). */
  static async parts(spec: EncodedSpec, opts: EngineOptions): Promise<EngineParts> {
    const s = spec.spec;
    const decoder = await FfmpegDecoder.create(s.decode, opts.ffmpeg ? { bin: opts.ffmpeg } : {});
    await decoder.selfTest(await Bun.file(opts.decodeSelfTest ?? DEFAULT_SELF_TEST).bytes());
    const manifest = await loadModelManifest(opts.modelsDir);
    let detector: Detector;
    switch (s.detector.kind) {
      case "yolox":
        detector = await OrtYolox.create(s, viewport(s), modelPath(opts.modelsDir, manifest, s.detector.sha256));
    }
    const viewCheck = await IdentityAndAim.load(s.view, s.source.rung, opts.blobsDir ?? DEFAULT_BLOBS);
    const identity = {
      version: ENGINE_VERSION,
      ort: ORT_VERSION,
      ffmpeg: decoder.version,
      modelSha256: s.detector.sha256,
    };
    return { decoder, detector, viewCheck, identity, ...(opts.log ? { log: opts.log } : {}) };
  }

  /**
   * An engine from given stages. Refuses (EngineRefusal) unless its identity runs the spec's pins (core's
   * checkEngineIdentity), as every Reading it prints must.
   */
  static assemble(spec: EncodedSpec, parts: EngineParts): Engine {
    try {
      checkEngineIdentity(parts.identity, spec.spec);
    } catch (e) {
      throw new EngineRefusal(
        `engine identity ${JSON.stringify(parts.identity)} does not run the spec's pins: ${(e as Error).message}`,
      );
    }
    return new Engine(spec, parts);
  }

  get identity(): Reading["engine"] {
    return this.parts.identity;
  }

  /**
   * Read the window starting at `startMs` (epoch ms, a whole second) from `source` (the Reading names its stream),
   * within `deadline` (deadline.ts); a read that reaches it throws ReadTimedOut, whichever stage it is in.
   */
  async read(startMs: number, source: SegmentSource, deadline = Deadline.after(READ_BUDGET_MS)): Promise<Reading> {
    this.log(`window ${iso(startMs)} +${this.spec.spec.window.lengthS * 1000} ms from ${source.description}`);
    let fetched: FetchedSegment[];
    try {
      fetched = await this.fetch(startMs, source, deadline);
    } catch (e) {
      if (e instanceof FeedDown) {
        this.log(`feed_down: ${e.message}`);
        return this.reading({ status: "feed_down" }, startMs, [], source.locator);
      }
      if (e instanceof FootageMissing) {
        this.log(`missing_segments: ${e.message}`);
        return this.reading({ status: "missing_segments" }, startMs, [], source.locator);
      }
      throw e;
    }
    this.log(`fetched sq ${fetched[0]!.sq}..${fetched.at(-1)!.sq} (${fetched.length} segments)`);

    const { decoder, viewCheck } = this.parts;
    const view = await deadline.race(viewCheck.check(fetched, decoder, deadline), "the view check");
    if (!viewMatches(view)) {
      this.log(`view_mismatch: ${JSON.stringify(view)}`);
      return this.reading({ status: "view_mismatch", view }, startMs, fetched, source.locator);
    }
    const { value, metric } = await this.count(fetched, startMs, deadline);
    return this.reading({ status: "ok", value, view, metric }, startMs, fetched, source.locator);
  }

  /**
   * The segments of the window's tracking range, planned and fetched from `source`. Throws FeedDown or FootageMissing
   * (which read() turns into failed Readings), or whatever else planning or fetching throws.
   */
  async fetch(startMs: number, source: SegmentSource, deadline: Deadline): Promise<FetchedSegment[]> {
    const fetched: FetchedSegment[] = [];
    const planned = await deadline.race(source.plan(trackingRange(this.spec.spec, startMs)), "planning the window");
    for (const seg of planned) fetched.push(await deadline.race(source.fetch(seg), `fetching sq ${seg.sq}`));
    return fetched;
  }

  /**
   * The spec's metric over the window's fetched segments (fetch()): every sampled frame decoded and detected, in order.
   * read() runs it once the view matches; a dump of a window whose view does not match runs it too
   * (scripts/dump-detections.ts), so that its count is scored apart from its view.
   */
  async count(
    fetched: readonly FetchedSegment[],
    startMs: number,
    deadline: Deadline,
  ): Promise<Pick<OkOutcome, "value" | "metric">> {
    const spec = this.spec.spec;
    const { decoder, detector } = this.parts;
    const clock: FrameClock = {
      offsetMs: fetched[0]!.pdtMs - startMs,
      fps: spec.source.rung.fps,
      lengthMs: spec.window.lengthS * 1000,
    };
    const metric = this.metric(clock);
    const every = spec.decode.sampleEvery;
    const plan = {
      ...detector.geometry,
      sampleEvery: every,
      firstSampled: firstSampled(fetched[0]!.pdtMs, clock.fps, every),
    };
    const t0 = performance.now();
    let step = 0;
    for await (const f of deadline.each(decoder.frames(fetched, plan, deadline), "the detection decode"))
      metric.observe({
        step: step++,
        frame: f.index,
        detections: await deadline.race(detector.detect(f.pixels), "detection"),
      });
    // Frame times assume every frame of every segment was decoded (sources check each segment's access units).
    const frames = fetched.reduce((n, s) => n + framesIn(s.durMs, clock.fps), 0);
    const sampled = sampledCount(frames, plan.firstSampled, every);
    if (step !== sampled) throw new Error(`decoded ${step} sampled frames, the segments hold ${sampled}`);
    const { value, metric: result } = metric.finish();
    for (const line of metric.diagnostics()) this.log(line);
    this.log(`${step} frames detected in ${((performance.now() - t0) / 1000).toFixed(1)} s; value ${value}`);
    return { value, metric: result };
  }

  private metric(clock: FrameClock): Metric {
    const { metric, source } = this.spec.spec;
    switch (metric.kind) {
      case "line_crossing":
        return new LineCrossing(metric, { w: source.rung.width, h: source.rung.height }, clock);
    }
  }

  private reading(
    outcome: { status: "missing_segments" | "feed_down" } | MismatchOutcome | OkOutcome,
    startMs: number,
    fetched: readonly FetchedSegment[],
    source: SourceLocator,
  ): Reading {
    const reading = ReadingV2.parse({
      schema: 2,
      specHash: this.spec.hash,
      source,
      window: { startMs, lengthMs: this.spec.spec.window.lengthS * 1000 },
      segments: fetched.map((s) => ({ sq: s.sq, pdtMs: s.pdtMs, durMs: s.durMs, payloadHash: toHex(s.payloadHash) })),
      evidenceRoot: toHex(evidenceRoot(fetched)),
      engine: this.identity,
      ...outcome,
    });
    checkReading(reading, this.spec, source);
    return reading;
  }
}
