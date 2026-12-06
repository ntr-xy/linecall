// The truth file's schema (HANDCOUNT.md): each vehicle's anchor kind, and the report of it beside the score; and its
// times, which must be the engine's for the same source frame.

import { describe, expect, test } from "bun:test";
import { detectionRecipeHash } from "@parallax/core";
import { join } from "node:path";
import { firstSampled } from "../src/decode";
import { anchorsOf, frameTimeMs, HandCount, truthEvents } from "../src/handcount";
import { DumpHeader, replay, type Dump } from "../src/replay";
import { goldenSpecs, loadGolden } from "./fixtures";

const DEV = join(import.meta.dir, "../handcounts/jackson-dev-2026-12-04T1730Z.json");
const devJson = async () => JSON.parse(await Bun.file(DEV).text());

/** The dev truth file as a version 2 file, with these anchors. */
const asV2 = async (anchors: (string | undefined)[]) => {
  const raw = await devJson();
  return {
    version: 2,
    ...raw,
    vehicles: raw.vehicles.map((v: object, i: number) => (anchors[i] === undefined ? v : { ...v, anchor: anchors[i] })),
  };
};

describe("HandCount versions and anchors", () => {
  test("a truth file without a version (v1, the dev window's) reads as all seen, its times unchanged", async () => {
    const h = HandCount.parse(await devJson());
    expect(h.version).toBe(1);
    expect(h.vehicles.map((v) => v.anchor)).toEqual(["seen", "seen", "seen", "seen", "seen"]);
    expect(truthEvents(h).map((e) => e.tMs)).toEqual(h.vehicles.map((v) => frameTimeMs(h, v.frame)));
    expect(anchorsOf(h)).toBe("anchors: 5 seen, 0 estimated, 0 unplaced");
  });

  test("a v1 file has no anchor field: one is refused, so a v2 file cannot pass as v1 by dropping its version", async () => {
    const raw = await devJson();
    raw.vehicles[1].anchor = "seen";
    expect(() => HandCount.parse(raw)).toThrow();
  });

  test("a v2 file needs every vehicle's anchor", async () => {
    expect(HandCount.parse(await asV2(["seen", "estimated", "seen", "unplaced", "seen"])).version).toBe(2);
    const missing = await asV2(["seen", "estimated", "seen", undefined, "seen"]);
    expect(() => HandCount.parse(missing)).toThrow();
    const v3 = { ...(await asV2(["seen", "seen", "seen", "seen", "seen"])), version: 3 };
    expect(() => HandCount.parse(v3)).toThrow();
  });

  test("estimated and unplaced vehicles are reported by time and direction", async () => {
    const h = HandCount.parse(await asV2(["seen", "estimated", "seen", "unplaced", "seen"]));
    const t = (i: number) => (frameTimeMs(h, h.vehicles[i]!.frame) / 1000).toFixed(2);
    expect(anchorsOf(h)).toBe(`anchors: 3 seen, 1 estimated (${t(1)} s down), 1 unplaced (${t(3)} s down)`);
  });

  test("an anchor kind the procedure does not define is refused", async () => {
    const visible = await asV2(["visible", "seen", "seen", "seen", "seen"]);
    expect(() => HandCount.parse(visible)).toThrow();
    const seen = await asV2(["seen", "seen", "seen", "seen", "seen"]);
    expect(() => HandCount.parse(seen)).not.toThrow();
  });
});

describe("hand-count times are the engine's", () => {
  test("the dev truth file's anchor rows, at the times recorded with its hash", async () => {
    // TRACKER-DECISIONS.md, the dev window's blind hand count: anchor rows at 2.00, 3.54, 5.14, 7.80 and 11.07 s.
    expect(truthEvents(HandCount.parse(await devJson())).map((e) => e.tMs)).toEqual([2003, 3537, 5137, 7803, 11070]);
  });

  test("a vehicle on the line at a source frame: the hand count times it as the engine's replay of a dump does", async () => {
    const encoded = (await goldenSpecs(await loadGolden())).primary;
    const startMs = Date.UTC(2026, 11, 4, 17, 30);
    const firstPdtMs = startMs - 4634; // preroll; frame 302 is at −4634 + 10066.67 ms
    const first = firstSampled(firstPdtMs, 30, 3);
    expect(first).toBe(2);
    const frame = 302;
    // The primary's line is y 7600 from x 2500 to 8000: a box whose bottom is above, on, then below it.
    const at = (f: number, y2: number) => ({ f, c: [[4800, y2 - 600, 5200, y2, 2, 0.9]] as Dump["rows"][number]["c"] });
    const rows = Array.from({ length: 200 }, (_, k) => first + 3 * k).map((f) =>
      f === frame - 3 ? at(f, 7300) : f === frame ? at(f, 7600) : f === frame + 3 ? at(f, 7900) : { f, c: [] },
    );
    const header = DumpHeader.parse({
      recipe: detectionRecipeHash(encoded.spec),
      source: { platform: "youtube", id: "3MUS7A8OTXo" },
      startMs,
      firstPdtMs,
      fps: 30,
      firstSampled: first,
      sampleEvery: 3,
      frames: rows.length,
      engine: { version: "0.3.0", ort: "1.31.1", ffmpeg: "9.0.2", modelSha256: encoded.spec.detector.sha256 },
      platform: "darwin-arm64",
      reading: { spec: "f".repeat(64), value: 1, evidenceRoot: "e".repeat(64) },
    });
    const { metric } = replay({ header, rows, sha256: "", rowsSha256: "" }, encoded);
    const hand = HandCount.parse({
      window: { feed: "tokyo-yasukuni", start: "2026-12-04T17:30:00Z" },
      footage: { video: "3MUS7A8OTXo", firstPdtMs, fps: 30 },
      slitscans: [{ file: "slit-0s.png", sha256: "a".repeat(64) }],
      vehicles: [{ frame, dir: 1, class: "car", lane: "l", note: "" }],
      adjudications: [],
    });
    expect(metric.events.map(({ tMs, dir }) => ({ tMs, dir }))).toEqual([{ tMs: 5432, dir: 1 }]);
    expect(truthEvents(hand)).toEqual([{ tMs: 5432, dir: 1 }]);
  });
});
