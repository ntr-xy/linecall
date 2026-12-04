// The reading engine: one spec, one window, one Reading.
//
// Engine.create() checks that this machine runs the spec as pinned (ffmpeg major.minor, ORT version and native
// binaries, model sha256, supported kinds, view blobs) and that its identity passes core's Reading checks, and refuses otherwise,
// so nothing fails after a long run. read() then runs the pipeline of pipeline.ts on a window and returns a Reading
// that passed ReadingV1 and checkReading. Only FeedDown and FootageMissing (positive evidence about the feed,
// errors.ts) and a view mismatch become failed Readings; every other failure throws and produces no Reading.
//
// Failed feed readings carry no segments, whether the failure surfaced while planning or while fetching: their
// evidence is the empty root, so two verifiers that reached the same conclusion at different moments (with the DVR
// window, and so the available segments, sliding in between) commit to the same reading.

import {
  checkReading,
  evidenceRoot,
  loadModelManifest,
  modelPath,
  ReadingV1,
  toHex,
  trackingRange,
  type EncodedSpec,
  type Reading,
} from "@parallax/core";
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
import { NoViewCheck, SobelOrientationV1 } from "./view";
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
    let viewCheck: ViewCheck;
    switch (s.view.kind) {
      case "none":
        viewCheck = new NoViewCheck();
        break;
      case "sobel_orientation_v1":
        viewCheck = await SobelOrientationV1.load(s.view, s.source.rung, opts.blobsDir ?? DEFAULT_BLOBS);
    }
    const identity = {
      version: ENGINE_VERSION,
      ort: ORT_VERSION,
      ffmpeg: decoder.version,
      modelSha256: s.detector.sha256,
    };
    return { decoder, detector, viewCheck, identity, ...(opts.log ? { log: opts.log } : {}) };
  }

  /**
   * An engine from given stages. Refuses (EngineRefusal) unless a Reading carrying this identity passes ReadingV1 and
   * checkReading against the spec, which is what every read must do before it is printed.
   */
  static assemble(spec: EncodedSpec, parts: EngineParts): Engine {
    const engine = new Engine(spec, parts);
    try {
      engine.reading({ status: "feed_down" }, 0, []);
    } catch (e) {
      throw new EngineRefusal(
        `engine identity ${JSON.stringify(parts.identity)} fails the Reading checks: ${(e as Error).message}`,
      );
    }
    return engine;
  }

  get identity(): Reading["engine"] {
    return this.parts.identity;
  }

  /**
   * Read the window starting at `startMs` (epoch ms, a whole second) from `source`, within `deadline` (deadline.ts);
   * a read that reaches it throws ReadTimedOut, whichever stage it is in.
   */
  async read(startMs: number, source: SegmentSource, deadline = Deadline.after(READ_BUDGET_MS)): Promise<Reading> {
    const spec = this.spec.spec;
    const lengthMs = spec.window.lengthS * 1000;
    const fetched: FetchedSegment[] = [];
    this.log(`window ${iso(startMs)} +${lengthMs} ms from ${source.description}`);
    try {
      const planned = await deadline.race(source.plan(trackingRange(spec, startMs)), "planning the window");
      for (const seg of planned) fetched.push(await deadline.race(source.fetch(seg), `fetching sq ${seg.sq}`));
    } catch (e) {
      if (e instanceof FeedDown) {
        this.log(`feed_down: ${e.message}`);
        return this.reading({ status: "feed_down" }, startMs, []);
      }
      if (e instanceof FootageMissing) {
        this.log(`missing_segments: ${e.message}`);
        return this.reading({ status: "missing_segments" }, startMs, []);
      }
      throw e;
    }
    this.log(`fetched sq ${fetched[0]!.sq}..${fetched.at(-1)!.sq} (${fetched.length} segments)`);

    const { decoder, detector, viewCheck } = this.parts;
    const view = await deadline.race(viewCheck.check(fetched, decoder, deadline), "the view check");
    if (!view.matches) {
      this.log(`view_mismatch: score ${view.view.score} below ${view.view.threshold}`);
      return this.reading({ status: "view_mismatch", view: view.view }, startMs, fetched);
    }

    const clock: FrameClock = { offsetMs: fetched[0]!.pdtMs - startMs, fps: spec.source.rung.fps, lengthMs };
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
    return this.reading({ status: "ok", value, view: view.view, metric: result }, startMs, fetched);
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
  ): Reading {
    const reading = ReadingV1.parse({
      schema: 1,
      specHash: this.spec.hash,
      window: { startMs, lengthMs: this.spec.spec.window.lengthS * 1000 },
      segments: fetched.map((s) => ({ sq: s.sq, pdtMs: s.pdtMs, durMs: s.durMs, payloadHash: toHex(s.payloadHash) })),
      evidenceRoot: toHex(evidenceRoot(fetched)),
      engine: this.identity,
      ...outcome,
    });
    checkReading(reading, this.spec);
    return reading;
  }
}
