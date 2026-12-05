// Read one window with the full engine and record every detector candidate before NMS, so NMS, tracker and metric
// can be replayed and scored in seconds (test/fixtures.ts, scripts/score.ts) instead of re-running inference.
//
//   bun packages/engine/scripts/dump-detections.ts --spec specs/<hash>.json --segments <capture dir> \
//       --source <platform>:<id> --start <YYYY-MM-DDTHH:MM:SSZ> --out <file.jsonl.gz> [--blobs <dir>]
//
// Output, gzip-compressed JSONL: a header line, then one line per sampled frame in order:
//   {"recipe", "source", "startMs", "firstPdtMs", "fps", "firstSampled", "sampleEvery", "frames", "engine", "platform",
//    "reading": {"spec", "value", "evidenceRoot"}}       recipe: core detectionRecipeHash of the spec (src/replay.ts)
//   {"f": frame, "c": [[x1, y1, x2, y2, cls, score], ...]}   candidates in anchor order, boxes in 1e-4 frame units

import { decodeSpec, detectionRecipeHash, parseSource } from "@parallax/core";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { DirectorySource } from "../src/directory-source";
import { Engine } from "../src/engine";
import type { Decoder, Detector } from "../src/pipeline";
import { DumpHeader } from "../src/replay";
import { parseRfc3339Ms } from "../src/time";
import { OrtYolox, suppress, type Candidate } from "../src/yolox";

const REPO = resolve(import.meta.dir, "../../..");
const { values } = parseArgs({
  options: {
    spec: { type: "string" },
    segments: { type: "string" },
    source: { type: "string" },
    blobs: { type: "string" },
    start: { type: "string" },
    out: { type: "string" },
  },
});
if (!values.spec || !values.segments || !values.source || !values.start || !values.out) {
  console.error(
    "usage: dump-detections.ts --spec <file> --segments <dir> --source <platform:id> --start <ISO> " +
      "--out <file.jsonl.gz> [--blobs <dir>]",
  );
  process.exit(64);
}
const spec = decodeSpec(await Bun.file(values.spec).bytes());
const startMs = parseRfc3339Ms(values.start);
const log = (l: string) => process.stderr.write(`dump: ${l}\n`);
const parts = await Engine.parts(spec, {
  modelsDir: join(REPO, "models"),
  ...(values.blobs ? { blobsDir: values.blobs } : {}),
  log,
});
const yolox = parts.detector;
if (!(yolox instanceof OrtYolox)) throw new Error("dumps record YOLOX candidates");
const det = spec.spec.detector;
const decoder = parts.decoder;

const rows: { f: number; c: Candidate[] }[] = [];
let frame = -1;
const recording: Detector = {
  geometry: yolox.geometry,
  detect: async (pixels) => {
    const c = await yolox.candidates(pixels);
    rows.push({ f: frame, c });
    return suppress(c, det.nms, det.contain);
  },
};
const decoding: Decoder = {
  async *frames(segments, plan, deadline) {
    for await (const f of decoder.frames(segments, plan, deadline)) {
      frame = f.index;
      yield f;
    }
  },
};
const source = await DirectorySource.open(values.segments, parseSource(values.source), spec.spec.source.rung);
const reading = await Engine.assemble(spec, { ...parts, detector: recording, decoder: decoding }).read(startMs, source);
if (reading.status !== "ok") throw new Error(`reading is ${reading.status}`);
const header: DumpHeader = {
  recipe: detectionRecipeHash(spec.spec),
  source: source.locator,
  startMs,
  firstPdtMs: reading.segments[0]!.pdtMs,
  fps: spec.spec.source.rung.fps,
  firstSampled: rows[0]!.f,
  sampleEvery: spec.spec.decode.sampleEvery,
  frames: rows.length,
  engine: reading.engine,
  platform: `${process.platform}-${process.arch}`,
  reading: { spec: spec.hash, value: reading.value, evidenceRoot: reading.evidenceRoot },
};
const lines = [JSON.stringify(header)];
for (const r of rows) lines.push(JSON.stringify({ f: r.f, c: r.c.map((x) => [...x.det.box, x.det.cls, x.score]) }));
await Bun.write(values.out, Bun.gzipSync(new TextEncoder().encode(lines.join("\n") + "\n"), { level: 9 }));
log(`wrote ${rows.length} frames to ${values.out}; value ${reading.value}`);
