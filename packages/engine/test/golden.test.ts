// Slow goldens: the full engine (decode, ORT, NMS, tracker) with the primary spec on each captured Tokyo window. Its
// detector candidates must equal the committed dump frame for frame, and its Reading the replayed run (events, value,
// evidence root). Roughly 1–2 minutes per window at the spec's 8 threads on an idle M2 Max (estimate; far longer
// under load). Fails, never skips, when fixtures are absent or the platform is not the one the dumps pin.

import { expect, test } from "bun:test";
import { viewMatches } from "@parallax/core";
import { join } from "node:path";
import { DirectorySource } from "../src/directory-source";
import { Engine } from "../src/engine";
import type { Detector } from "../src/pipeline";
import { loadDump } from "../src/replay";
import { OrtYolox, suppress } from "../src/yolox";
import { dumpFile, goldenSpecs, loadGolden, verifiedWindowDir } from "./fixtures";

const golden = await loadGolden();
const specs = await goldenSpecs(golden);
const spec = specs.primary;
const model = golden.primary;
const parts = await Engine.parts(spec, {
  modelsDir: join(import.meta.dir, "../../../models"),
  blobsDir: specs.blobsDir,
  log: (line) => process.stderr.write(`  ${line}\n`),
});
const yolox = parts.detector;
if (!(yolox instanceof OrtYolox)) throw new Error("the primary spec's detector is YOLOX");
const { nms, contain } = spec.spec.detector;

for (const w of golden.windows)
  test(
    `golden ${w.name}: the engine reproduces its dump and reading`,
    async () => {
      const platform = `${process.platform}-${process.arch}`;
      if (platform !== golden.platform)
        throw new Error(
          `the goldens pin ORT's output on ${golden.platform}; this is ${platform} (regenerate the dumps)`,
        );
      const dir = await verifiedWindowDir(w);
      const file = `${w.name}-${model}.jsonl.gz`;
      const dump = await loadDump(dumpFile(file));
      const run = golden.runs.find((r) => r.dump === file && r.tracker === spec.spec.metric.tracker.kind)!;
      const seen: (number[] | number)[][][] = [];
      const recording: Detector = {
        geometry: yolox.geometry,
        detect: async (pixels) => {
          const c = await yolox.candidates(pixels);
          seen.push(c.map((x) => [...x.det.box, x.det.cls, x.score]));
          return suppress(c, nms, contain);
        },
      };
      const reading = await Engine.assemble(spec, { ...parts, detector: recording }).read(
        w.startMs,
        await DirectorySource.open(dir, w.source, spec.spec.source.rung),
      );
      expect(seen).toEqual(dump.rows.map((r) => r.c));
      expect(reading.status).toBe("ok");
      if (reading.status !== "ok") return;
      expect(reading.source).toEqual(w.source);
      expect(viewMatches(reading.view)).toBe(true);
      expect(reading.evidenceRoot).toBe(dump.header.reading.evidenceRoot);
      // The dump's detections are this machine's: same ORT, ffmpeg and model (the engine's version may have moved on).
      const pinned = ({ ort, ffmpeg, modelSha256 }: typeof reading.engine) => ({ ort, ffmpeg, modelSha256 });
      expect(pinned(reading.engine)).toEqual(pinned(dump.header.engine));
      expect(reading.value).toBe(dump.header.reading.value);
      expect(reading.metric.events).toEqual(run.events);
      expect(reading.value).toBe(run.value);
    },
    30 * 60_000,
  );
