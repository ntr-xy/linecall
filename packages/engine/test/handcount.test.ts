// The truth file's schema (HANDCOUNT.md): each vehicle's anchor kind, and the report of it beside the score.

import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { anchorsOf, frameTimeMs, HandCount, truthEvents } from "../src/handcount";

const DEV = join(import.meta.dir, "../handcounts/jackson-dev-2026-12-04T1730Z.json");
const devJson = async () => JSON.parse(await Bun.file(DEV).text());

describe("HandCount anchors", () => {
  test("a truth file written before the anchor field reads as all seen, its times unchanged", async () => {
    const h = HandCount.parse(await devJson());
    expect(h.vehicles.map((v) => v.anchor)).toEqual(["seen", "seen", "seen", "seen", "seen"]);
    expect(truthEvents(h).map((e) => e.tMs)).toEqual(h.vehicles.map((v) => frameTimeMs(h, v.frame)));
    expect(anchorsOf(h)).toBe("anchors: 5 seen, 0 estimated, 0 unplaced");
  });

  test("estimated and unplaced vehicles are reported by time and direction", async () => {
    const raw = await devJson();
    raw.vehicles[1].anchor = "estimated";
    raw.vehicles[3].anchor = "unplaced";
    raw.vehicles[4].anchor = "seen";
    const h = HandCount.parse(raw);
    const t = (i: number) => (frameTimeMs(h, h.vehicles[i]!.frame) / 1000).toFixed(2);
    expect(anchorsOf(h)).toBe(`anchors: 3 seen, 1 estimated (${t(1)} s down), 1 unplaced (${t(3)} s down)`);
  });

  test("an anchor kind the procedure does not define is refused", async () => {
    const raw = await devJson();
    raw.vehicles[0].anchor = "visible";
    expect(() => HandCount.parse(raw)).toThrow();
  });
});
