// Read one window with the full engine and record every detector candidate before NMS, so NMS, tracker and metric
// can be replayed and scored in seconds (test/fixtures.ts, scripts/score.ts) instead of re-running inference.
//
//   bun packages/engine/scripts/dump-detections.ts --spec specs/<hash>.json --segments <capture dir> \
//       --source <platform>:<id> --start <YYYY-MM-DDTHH:MM:SSZ> --out <file.jsonl.gz> --reading <file.json> \
//       [--blobs <dir>]
//
// --reading receives the engine's outcome for the window: the Reading it gave, whatever its status (scripts/score.ts
// reports its view and excludes a feed failure), or an unread capture's record (below). A window whose view does not
// match is still counted, by the engine's own detection and metric (Engine.count, what a read runs after a matching
// view), and dumped: its count is scored apart from its view (TRACKER-DECISIONS.md, the scorer as amended on
// 2026-12-05). A feed failure has no footage: the reading is written and no dump. A capture that cannot provide the window (CaptureIncomplete: no readable index, a
// segment missing or not the segment) gives no Reading, since it says nothing about the feed; its record
// (src/scoring.ts UnreadCapture) is written in the reading's place, no dump, and the exit status is 66 (as the CLI's):
// score.ts excludes the window and reports it, so a capture failure is never an omission (the scorer as amended on
// 2026-12-06).
//
// Output, gzip-compressed JSONL: a header line, then one line per sampled frame in order:
//   {"recipe", "source", "startMs", "firstPdtMs", "fps", "firstSampled", "sampleEvery", "frames", "engine", "platform",
//    "reading": {"spec", "value", "evidenceRoot"}}       recipe: core detectionRecipeHash of the spec (src/replay.ts);
//                                                        value: the count of these rows under the spec
//   {"f": frame, "c": [[x1, y1, x2, y2, cls, score], ...]}   candidates in anchor order, boxes in 1e-4 frame units

import { decodeSpec, detectionRecipeHash, evidenceRoot, parseSource, toHex, type Reading } from "@parallax/core";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { DirectorySource } from "../src/directory-source";
import { CaptureIncomplete } from "../src/errors";
import { Deadline, READ_BUDGET_MS } from "../src/deadline";
import { Engine } from "../src/engine";
import type { Decoder, Detector } from "../src/pipeline";
import { DumpHeader } from "../src/replay";
import { UnreadCapture } from "../src/scoring";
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
    reading: { type: "string" },
  },
});
if (!values.spec || !values.segments || !values.source || !values.start || !values.out || !values.reading) {
  console.error(
    "usage: dump-detections.ts --spec <file> --segments <dir> --source <platform:id> --start <ISO> " +
      "--out <file.jsonl.gz> --reading <file.json> [--blobs <dir>]",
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
const engine = Engine.assemble(spec, { ...parts, detector: recording, decoder: decoding });
const locator = parseSource(values.source);
let source: DirectorySource;
let reading: Reading;
try {
  source = await DirectorySource.open(values.segments, locator, spec.spec.source.rung);
  reading = await engine.read(startMs, source);
} catch (e) {
  if (!(e instanceof CaptureIncomplete)) throw e;
  const unread = UnreadCapture.parse({ capture: "incomplete", source: locator, startMs, reason: e.message });
  await Bun.write(values.reading, JSON.stringify(unread, null, 2) + "\n");
  log(`the capture cannot provide the window (${e.message}): wrote its record to ${values.reading}, no dump`);
  process.exit(66);
}
await Bun.write(values.reading, JSON.stringify(reading, null, 2) + "\n");
let value: number;
switch (reading.status) {
  case "ok":
    value = reading.value;
    break;
  case "view_mismatch": {
    log(`view_mismatch: counting the window anyway, for its count to be scored apart from its view`);
    const fetched = await engine.fetch(startMs, source, Deadline.after(READ_BUDGET_MS));
    if (toHex(evidenceRoot(fetched)) !== reading.evidenceRoot)
      throw new Error("the window's segments changed between the read and the count");
    value = (await engine.count(fetched, startMs, Deadline.after(READ_BUDGET_MS))).value;
    break;
  }
  case "missing_segments":
  case "feed_down":
    log(`reading is ${reading.status}: a feed failure has no footage, so no dump; wrote ${values.reading}`);
    process.exit(0);
}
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
  reading: { spec: spec.hash, value, evidenceRoot: reading.evidenceRoot },
};
const lines = [JSON.stringify(header)];
for (const r of rows) lines.push(JSON.stringify({ f: r.f, c: r.c.map((x) => [...x.det.box, x.det.cls, x.score]) }));
await Bun.write(values.out, Bun.gzipSync(new TextEncoder().encode(lines.join("\n") + "\n"), { level: 9 }));
log(
  `wrote ${rows.length} frames to ${values.out} (count ${value}) and the ${reading.status} reading to ${values.reading}`,
);
