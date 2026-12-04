// The windows view calibration reads, through the pinned decoder (F1, F4, F6): every input refused by name, by its
// resolved path and if it is a file with another hard link, a capture directory read as the engine reads a window (whole, or partial for a negative), a loose
// segment file as a window of one segment. The captures here are built from the Boston vector segment (the only whole
// segment among the vectors), so a capture's pictures are all alike and its sampled sq say which segments were decoded.

import { describe, expect, test } from "bun:test";
import { decodeSpec } from "@parallax/core";
import { link, mkdir, mkdtemp, realpath, symlink, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Deadline } from "../src/deadline";
import { FfmpegDecoder } from "../src/decode";
import { SegmentDefect, WrongRung } from "../src/errors";
import { HeldOutRefusal } from "../src/view-calibration";
import { captureWindow, looseWindow, readInput, readWindow, resolveInput } from "../src/view-calibration-input";
import { firstPicture } from "../src/view";
import { withoutIdr } from "./support/nal-edit";

const ROOT = join(import.meta.dir, "../../..");
const { spec } = decodeSpec(
  await Bun.file(join(ROOT, "specs/d69b31465d76d6add3681e08de573545d72a1c725cc40a0b278ab421e733f8aa.json")).bytes(),
);
const rung = spec.source.rung;
const BOSTON = await Bun.file(join(ROOT, "vectors/mpegts/boston-4849211-itag95-whole.mpegts")).bytes();
const decoder = await FfmpegDecoder.create(spec.decode);
await decoder.selfTest(BOSTON);
const picture = async (bytes: Uint8Array, frames: number) =>
  firstPicture(
    { sq: 0, pdtMs: 0, durMs: 1, bytes, payloadHash: new Uint8Array(32) },
    frames,
    rung,
    decoder,
    Deadline.after(60_000),
  );

const T0 = Date.parse("2026-12-04T13:29:55.000Z");
/**
 * A capture directory: report.json over [start, start + spanS) and segments of 2 s (the Boston segment's 60 frames)
 * from `firstPdt`, sq 100 up; segment k's bytes are `bytes(k)`.
 */
async function capture(
  dir: string,
  { spanS = 10, firstPdt = T0, count = 5, bytes = (_: number): Uint8Array => BOSTON } = {},
): Promise<string> {
  await mkdir(dir, { recursive: true });
  const segments = Array.from({ length: count }, (_, k) => ({
    sq: 100 + k,
    pdt: new Date(firstPdt + 2000 * k).toISOString(),
    durationS: 2,
  }));
  await Bun.write(
    join(dir, "report.json"),
    JSON.stringify({
      video: "vid00000001",
      window: { start: new Date(T0).toISOString(), end: new Date(T0 + spanS * 1000).toISOString() },
      segments,
    }),
  );
  for (const [k, s] of segments.entries()) await Bun.write(join(dir, `${s.sq}.ts`), bytes(k));
  return dir;
}

describe("held-out refusal by resolved path (F1)", () => {
  test("a symlinked directory or file into a held-out capture is refused; an ordinary path resolves", async () => {
    const dir = await mkdtemp(join(tmpdir(), "parallax-calib-in-"));
    await mkdir(join(dir, "out/C@95+heldout"), { recursive: true });
    await Bun.write(join(dir, "out/C@95+heldout/1.ts"), "x");
    await symlink(join(dir, "out/C@95+heldout"), join(dir, "innocent"));
    await symlink(join(dir, "out/C@95+heldout/1.ts"), join(dir, "loose.ts"));
    await expect(resolveInput(join(dir, "innocent"))).rejects.toThrow(HeldOutRefusal);
    await expect(readInput(join(dir, "innocent/1.ts"))).rejects.toThrow(HeldOutRefusal);
    await expect(readInput(join(dir, "loose.ts"))).rejects.toThrow(HeldOutRefusal);
    await expect(resolveInput(join(dir, "out/C@95+heldout"))).rejects.toThrow(HeldOutRefusal);
    await Bun.write(join(dir, "plain.ts"), "y");
    expect(await resolveInput(join(dir, "plain.ts"))).toBe(await realpath(join(dir, "plain.ts")));
    expect(new TextDecoder().decode(await readInput(join(dir, "plain.ts")))).toBe("y");
  });

  test("a file with another hard link is refused before it is read: the other name may be a held-out capture's", async () => {
    const dir = await mkdtemp(join(tmpdir(), "parallax-calib-in-"));
    await mkdir(join(dir, "sealed/C@95+heldout"), { recursive: true });
    await Bun.write(join(dir, "sealed/C@95+heldout/102.ts"), BOSTON);
    await link(join(dir, "sealed/C@95+heldout/102.ts"), join(dir, "innocent.ts"));
    await expect(resolveInput(join(dir, "innocent.ts"))).rejects.toThrow(HeldOutRefusal);
    await expect(readInput(join(dir, "innocent.ts"))).rejects.toThrow(/innocent\.ts has 2 hard links/);
    // In a capture: refused when that segment is read.
    const cap = await capture(join(dir, "c/C@95+night"));
    await unlink(join(cap, "102.ts"));
    await link(join(dir, "sealed/C@95+heldout/102.ts"), join(cap, "102.ts"));
    await expect(captureWindow(cap, true, rung, decoder)).rejects.toThrow(/102\.ts has 3 hard links/);
    // A directory's link count is its entries': it is not refused for it.
    expect(await resolveInput(join(dir, "c"))).toBe(await realpath(join(dir, "c")));
  });

  test("a capture whose segment is a symlink into a held-out capture is refused when that segment is read", async () => {
    const dir = await mkdtemp(join(tmpdir(), "parallax-calib-in-"));
    await mkdir(join(dir, "sealed/C@95+heldout"), { recursive: true });
    await Bun.write(join(dir, "sealed/C@95+heldout/102.ts"), BOSTON);
    const cap = await capture(join(dir, "c/C@95+night"));
    await unlink(join(cap, "102.ts"));
    await symlink(join(dir, "sealed/C@95+heldout/102.ts"), join(cap, "102.ts"));
    await expect(captureWindow(cap, true, rung, decoder)).rejects.toThrow(HeldOutRefusal);
  });
});

describe("a capture directory, through the pinned decoder", () => {
  test("its five pictures are the first frames of the sampled segments, decoded on their own", async () => {
    const dir = await mkdtemp(join(tmpdir(), "parallax-calib-in-"));
    const cap = await capture(join(dir, "c/C@95+night"), { spanS: 20, count: 10 });
    const w = await captureWindow(cap, true, rung, decoder);
    expect(w.video).toBe("vid00000001");
    expect(w.sqs).toEqual([100, 101, 102, 103, 104, 105, 106, 107, 108, 109]);
    // N = 10: positions floor((2k + 1) × 10 / 10) = 1, 3, 5, 7, 9.
    expect(w.sampled).toEqual([101, 103, 105, 107, 109]);
    expect(w.partial).toBeNull();
    expect(w.span).toEqual({ startMs: T0, endMs: T0 + 20_000 });
    expect(w.real).toBe(await realpath(cap));
    expect(w.label).toBe("vid00000001 2026-12-04T13:29:55.000Z C@95+night");
    const b = await picture(BOSTON, 60);
    expect(w.pictures).toEqual([b, b, b, b, b]);
  });

  test("a window of fewer than five segments repeats them at the sampled positions", async () => {
    const dir = await mkdtemp(join(tmpdir(), "parallax-calib-in-"));
    const w = await captureWindow(
      await capture(join(dir, "p/C@95+probe"), { spanS: 4, count: 2 }),
      true,
      rung,
      decoder,
    );
    // N = 2: positions floor((2k + 1) × 2 / 10) = 0, 0, 1, 1, 1.
    expect(w.sampled).toEqual([100, 100, 101, 101, 101]);
    expect(w.pictures.length).toBe(5);
  });

  test("a positive must hold its whole span; a negative that does not is read as its overlapping run, marked partial", async () => {
    const dir = await mkdtemp(join(tmpdir(), "parallax-calib-in-"));
    // The first segment starts 1 s after the span: the span is not covered.
    const late = await capture(join(dir, "late/C@95"), { firstPdt: T0 + 1000, count: 5 });
    await expect(captureWindow(late, true, rung, decoder)).rejects.toThrow(/late\/C@95: /);
    const w = await captureWindow(late, false, rung, decoder);
    expect(w.partial).toStartWith("partial: ");
    // Segments 100..104 at +1..+11 s overlap the 10 s span: 100..104 (104 starts at +9 s).
    expect(w.sqs).toEqual([100, 101, 102, 103, 104]);
    expect(w.pictures.length).toBe(5);
  });

  test("a segment that is not a whole segment of the rung is refused, as a source refuses it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "parallax-calib-in-"));
    const cap = await capture(join(dir, "bad/C@95"), { bytes: (k) => (k === 2 ? withoutIdr(BOSTON) : BOSTON) });
    await expect(captureWindow(cap, true, rung, decoder)).rejects.toThrow(SegmentDefect);
  });
});

describe("a loose segment file", () => {
  test("a window of one segment: its first frame at every sampled position", async () => {
    const dir = await mkdtemp(join(tmpdir(), "parallax-calib-in-"));
    await Bun.write(join(dir, "dMufmNEwXRc.ts"), BOSTON);
    const w = await readWindow(join(dir, "dMufmNEwXRc.ts"), false, rung, decoder);
    expect(w.video).toBe("dMufmNEwXRc");
    expect(w.span).toBeNull();
    expect(w.sha256).toBe(new Bun.CryptoHasher("sha256").update(BOSTON).digest("hex"));
    expect(w.sampled).toEqual([0, 0, 0, 0, 0]);
    expect(w.label).toBe("dMufmNEwXRc (loose dMufmNEwXRc.ts)");
    const b = await picture(BOSTON, 60);
    expect(w.pictures).toEqual([b, b, b, b, b]);
  });

  test("its bytes pass validateStream: another encode or a first slice that is not IDR is refused", async () => {
    const dir = await mkdtemp(join(tmpdir(), "parallax-calib-in-"));
    await Bun.write(join(dir, "a.ts"), BOSTON);
    await expect(looseWindow(join(dir, "a.ts"), { ...rung, width: 1920, height: 1080 }, decoder)).rejects.toThrow(
      WrongRung,
    );
    await Bun.write(join(dir, "b.ts"), withoutIdr(BOSTON));
    await expect(looseWindow(join(dir, "b.ts"), rung, decoder)).rejects.toThrow(SegmentDefect);
  });
});
