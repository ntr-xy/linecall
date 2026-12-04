// The reading engine: one spec, one window, one Reading.
//
// Engine.create() checks that this machine runs the spec as pinned (ffmpeg major.minor, ORT version, model sha256,
// supported kinds) and refuses otherwise. read() then runs the pipeline of pipeline.ts on a window and returns a
// schema-valid Reading. Feed failures become statuses (missing_segments, feed_down, view_mismatch); everything else
// (refusals, a window not finished yet, engine bugs) throws, because it says nothing about the window.

import {
  checkReading,
  evidenceRoot,
  loadModelManifest,
  modelPath,
  ReadingV1,
  toHex,
  type EncodedSpec,
  type Reading,
} from "@parallax/core";
import pkg from "../package.json" with { type: "json" };
import { FfmpegDecoder } from "./decode";
import { EngineRefusal, FeedUnavailable, SegmentUnavailable } from "./errors";
import { viewport } from "./geometry";
import { LineCrossing } from "./line-crossing";
import type { Detector, FrameClock, Metric, SegmentSource, ViewCheck } from "./pipeline";
import { framesIn, type FetchedSegment } from "./segment";
import { NoViewCheck } from "./view";
import { captureRange, planWindow } from "./window";
import { ORT_VERSION, OrtYolox } from "./yolox";

/** Semver of this engine (the TypeScript engine; the Rust port will carry its own). */
export const ENGINE_VERSION: string = pkg.version;

export type EngineOptions = {
  /** Directory holding models/manifest.json and the model files. */
  modelsDir: string;
  ffmpeg?: string;
  log?: (line: string) => void;
};

export class Engine {
  private constructor(
    readonly spec: EncodedSpec,
    private readonly decoder: FfmpegDecoder,
    private readonly detector: Detector,
    private readonly viewCheck: ViewCheck,
    private readonly log: (line: string) => void,
  ) {}

  static async create(spec: EncodedSpec, opts: EngineOptions): Promise<Engine> {
    const s = spec.spec;
    const decoder = await FfmpegDecoder.create(s.decode, opts.ffmpeg);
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
        throw new EngineRefusal(`engine ${ENGINE_VERSION} does not implement view kind ${s.view.kind}`);
    }
    return new Engine(spec, decoder, detector, viewCheck, opts.log ?? (() => {}));
  }

  get identity(): Reading["engine"] {
    return {
      version: ENGINE_VERSION,
      ort: ORT_VERSION,
      ffmpeg: this.decoder.version,
      modelSha256: this.spec.spec.detector.sha256,
    };
  }

  /** Read the window starting at `startMs` (epoch ms) from `source`. */
  async read(startMs: number, source: SegmentSource): Promise<Reading> {
    const spec = this.spec.spec;
    const lengthMs = spec.window.lengthS * 1000;
    const range = captureRange(spec, startMs);
    const fetched: FetchedSegment[] = [];
    const failed = (status: "missing_segments" | "feed_down", reason: string): Reading => {
      this.log(`${status}: ${reason}`);
      return this.reading({ status }, startMs, fetched);
    };

    this.log(`window ${new Date(startMs).toISOString()} +${lengthMs} ms from ${source.description}`);
    let index;
    try {
      index = await source.index(range);
    } catch (e) {
      if (e instanceof FeedUnavailable) return failed("feed_down", e.message);
      throw e;
    }
    const plan = planWindow(index, range);
    if (!plan.ok) return failed(plan.status, plan.reason);
    for (const seg of plan.segments) {
      try {
        fetched.push(await source.fetch(seg));
      } catch (e) {
        if (e instanceof SegmentUnavailable) return failed("missing_segments", e.message);
        throw e;
      }
    }
    this.log(`fetched sq ${fetched[0]!.sq}..${fetched.at(-1)!.sq} (${fetched.length} segments)`);

    const view = await this.viewCheck.check(fetched, this.decoder);
    if (!view.matches) {
      this.log(`view_mismatch: score ${view.view.score} below ${view.view.threshold}`);
      return this.reading({ status: "view_mismatch", view: view.view }, startMs, fetched);
    }

    const clock: FrameClock = { offsetMs: fetched[0]!.pdtMs - startMs, fps: spec.source.rung.fps, lengthMs };
    const metric = this.metric(clock);
    const t0 = performance.now();
    let step = 0;
    for await (const f of this.decoder.frames(fetched, this.detector.framePlan))
      metric.observe({ step: step++, frame: f.index, detections: await this.detector.detect(f.pixels) });
    // Frame times assume every frame of every segment was decoded (sources check each segment's access units).
    const frames = fetched.reduce((n, s) => n + framesIn(s.durMs, clock.fps), 0);
    const sampled = Math.ceil(frames / this.detector.framePlan.sampleEvery);
    if (step !== sampled) throw new Error(`decoded ${step} sampled frames, the segments hold ${sampled}`);
    const { value, metric: result } = metric.finish();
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
    outcome:
      | { status: "missing_segments" | "feed_down" }
      | { status: "view_mismatch"; view: Extract<Reading, { status: "view_mismatch" }>["view"] }
      | Pick<Extract<Reading, { status: "ok" }>, "status" | "value" | "view" | "metric">,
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
