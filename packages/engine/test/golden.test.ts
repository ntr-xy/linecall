// Golden gate: the engine reads each captured window to exactly the pinned Reading (value, every event's time,
// track, direction and class, and the evidence root). Full inference: roughly 1–2 minutes per window at the spec's
// 8 threads on an otherwise idle M2 Max, longer under load. Fails, never skips, when fixtures are not materialized
// (see fixtures.ts).

import { expect, test } from "bun:test";
import { decodeSpec } from "@parallax/core";
import { join } from "node:path";
import { DirectorySource } from "../src/directory-source";
import { Engine } from "../src/engine";
import { loadGolden, specFile, verifiedWindowDir } from "./fixtures";

const golden = await loadGolden();
const spec = decodeSpec(await Bun.file(specFile(golden)).bytes());
const engine = await Engine.create(spec, {
  modelsDir: join(import.meta.dir, "../../../models"),
  log: (line) => process.stderr.write(`  ${line}\n`),
});

for (const w of golden.windows)
  test(`golden ${w.name}: the pinned events are the spike pipeline's vehicles`, () => {
    // Fixture consistency, no inference: same vehicles, times within the quantization tolerance.
    const key = (e: { track: number; dir: number; cls: number }) => `${e.track}/${e.dir}/${e.cls}`;
    expect(w.expected.events.map(key).sort()).toEqual(w.spikeEvents.map(key).sort());
    const spikeT = new Map(w.spikeEvents.map((e) => [e.track, e.tMs]));
    for (const e of w.expected.events)
      expect(Math.abs(e.tMs - spikeT.get(e.track)!)).toBeLessThanOrEqual(golden.spikeToleranceMs);
  });

for (const w of golden.windows)
  test(
    `golden ${w.name}: ${w.expected.value} crossings`,
    async () => {
      const dir = await verifiedWindowDir(w);
      const reading = await engine.read(w.startMs, await DirectorySource.open(dir, spec.spec.source));
      expect(reading.status).toBe("ok");
      if (reading.status !== "ok") return;
      expect(reading.evidenceRoot).toBe(w.expected.evidenceRoot);
      expect(reading.segments.map((s) => s.sq)).toEqual(w.segments.map((s) => s.sq));
      expect(reading.metric.events).toEqual(w.expected.events);
      expect(reading.value).toBe(w.expected.value);
    },
    15 * 60_000,
  );
