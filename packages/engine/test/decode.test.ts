// The decoder and tool runner against real processes: a normal run completes, a stopped consumer kills ffmpeg, a
// deadline kills a hung tool.

import { expect, test } from "bun:test";
import { decodeSpec } from "@parallax/core";
import { join } from "node:path";
import { Deadline } from "../src/deadline";
import { FfmpegDecoder, firstSampled, sampledCount, toolVersion } from "../src/decode";
import { EngineRefusal, ReadTimedOut } from "../src/errors";
import { ORPHAN_GRACE_MS, runTool, ToolFailure } from "../src/proc";
import { validateSegment } from "../src/segment";
import { withoutPicture } from "./support/nal-edit";

const ROOT = join(import.meta.dir, "../../..");
const { spec } = decodeSpec(
  await Bun.file(join(ROOT, "specs/59087726df9770ef2ddc324782b28edc11d90da0502eee3d7a0df561800956d9.json")).bytes(),
);
// A real whole segment: 2 s at 30 fps, 720p (vectors/mpegts).
const bytes = await Bun.file(join(ROOT, "vectors/mpegts/boston-4849211-itag95-whole.mpegts")).bytes();
const info = { sq: 4849211, pdtMs: 0, durMs: 2000 };
const segment = { ...info, bytes, payloadHash: validateSegment(bytes, info, spec.source.rung) };
const plan = {
  sampleEvery: 3,
  firstSampled: 0,
  crop: { x: 0, y: 0, w: 64, h: 32 },
  scale: { w: 32, h: 16 },
  pad: { w: 32, h: 32, gray: 114 },
  pixelFormat: "bgr24" as const,
};

test("sampling phase: the first sampled frame makes its absolute frame number a multiple of sampleEvery", () => {
  // Absolute frame number floor(pdtMs × fps / 1000): 30, 31, 32 at 1000, 1034, 1067 ms.
  expect([1000, 1034, 1067].map((pdt) => firstSampled(pdt, 30, 3))).toEqual([0, 2, 1]);
  for (let pdt = 1_796_337_834_000; pdt < 1_796_337_834_000 + 200; pdt += 7) {
    const first = firstSampled(pdt, 30, 3);
    expect(first).toBeLessThan(3);
    expect((Math.floor((pdt * 30) / 1000) + first) % 3).toBe(0);
    // A window whose footage starts 5 s (150 frames) later samples the same absolute frames.
    expect(firstSampled(pdt + 5000, 30, 3)).toBe(first);
  }
  expect(firstSampled(1000, 30, 1)).toBe(0);
});

test("sampledCount: the sampled frames among a run, for each phase", () => {
  expect([0, 1, 2].map((first) => sampledCount(60, first, 3))).toEqual([20, 20, 20]);
  expect([0, 1, 2].map((first) => sampledCount(59, first, 3))).toEqual([20, 20, 19]);
  expect([sampledCount(2, 2, 3), sampledCount(3, 2, 3), sampledCount(0, 0, 3), sampledCount(150, 0, 1)]).toEqual([
    0, 1, 0, 150,
  ]);
});

test("ffmpeg's version is reported as major.minor.patch", async () => {
  expect(await toolVersion("ffmpeg")).toMatch(/^9\.0\.\d+$/);
});

test("this ffmpeg passes every decode self-test; a wrong segment is refused", async () => {
  const decoder = await FfmpegDecoder.create(spec.decode);
  await decoder.selfTest(bytes);
  await expect(decoder.selfTest(bytes.subarray(1))).rejects.toThrow(EngineRefusal);
});

test("a decode runs to completion: every 3rd of 60 frames, each the padded plan size", async () => {
  const decoder = await FfmpegDecoder.create(spec.decode);
  const frames = [];
  for await (const f of decoder.frames([segment], plan, Deadline.after(60_000))) frames.push(f);
  expect(frames.map((f) => f.index)).toEqual(Array.from({ length: 20 }, (_, k) => 3 * k));
  expect(frames.every((f) => f.pixels.length === 32 * 32 * 3)).toBe(true);
  // The padding is the plan's gray.
  expect(frames[0]!.pixels.at(-1)).toBe(114);
});

test("every decoded frame is counted: fewer frames than access units is an error, not a shifted sample", async () => {
  // One access unit mid-segment holds no picture: ffmpeg drops it silently and exits 0. Sampled-frame counts cannot
  // see it (ceil(59 / 3) = ceil(60 / 3)), but every later frame number would be off by one.
  const decoder = await FfmpegDecoder.create(spec.decode);
  const broken = { ...segment, bytes: withoutPicture(bytes, 30) };
  const consume = async () => {
    for await (const _ of decoder.frames([broken], plan, Deadline.after(60_000)));
  };
  await expect(consume()).rejects.toThrow("ffmpeg decoded 59 frames from 60 access units");
});

test("a consumer that stops early leaves no ffmpeg running", async () => {
  const decoder = await FfmpegDecoder.create(spec.decode);
  const before = await ffmpegCount();
  for await (const _ of decoder.frames([segment, segment, segment], plan, Deadline.after(60_000))) break;
  await Bun.sleep(200);
  expect(await ffmpegCount()).toBeLessThanOrEqual(before);
});

test("a tool past its deadline is killed and reported", async () => {
  await expect(runTool(["sleep", "5"], { timeoutMs: 200 })).rejects.toThrow(ToolFailure);
  await expect(runTool(["no-such-tool-parallax"], { timeoutMs: 1000 })).rejects.toThrow(/could not start/);
  expect((await runTool(["sh", "-c", "exit 3"], { timeoutMs: 5000 })).code).toBe(3);
});

for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const)
  test(`${signal} to the engine kills the tool groups it started`, async () => {
    // The verifier signals the engine's own group; tools live in groups of their own, so the engine must kill them.
    const marker = `${40 + Math.random()}`.slice(0, 8);
    const engine = Bun.spawn(["bun", join(import.meta.dir, "support/forking-engine.ts"), marker], { stdout: "pipe" });
    const reader = engine.stdout.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("started\n");
    const running = async () =>
      new TextDecoder().decode((await runTool(["pgrep", "-f", `sleep ${marker}`], { timeoutMs: 5000 })).stdout).trim();
    expect(await running()).not.toBe(""); // the tool and the child it forked
    engine.kill(signal);
    expect(await engine.exited).toBe(128 + { SIGTERM: 15, SIGINT: 2, SIGHUP: 1 }[signal]);
    await Bun.sleep(100);
    expect(await running()).toBe("");
  });

test("an engine killed outright leaves no tool behind: the tool group ends at its own deadline", async () => {
  const marker = `${50 + Math.random()}`.slice(0, 8);
  const engine = Bun.spawn(["bun", join(import.meta.dir, "support/forking-engine.ts"), marker, "1000"], {
    stdout: "pipe",
  });
  const reader = engine.stdout.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toBe("started\n");
  const running = async () =>
    new TextDecoder().decode((await runTool(["pgrep", "-f", `sleep ${marker}`], { timeoutMs: 5000 })).stdout).trim();
  engine.kill("SIGKILL"); // no handler runs: the engine's own timer dies with it
  await engine.exited;
  expect(await running()).not.toBe(""); // orphaned, for now
  await Bun.sleep(1000 + ORPHAN_GRACE_MS + 500);
  expect(await running()).toBe("");
}, 15_000);

test("the deadline kills every process the tool forked, and returns on time", async () => {
  // Like the PyInstaller yt-dlp: a parent that forks a long-lived child holding the same stdout.
  const marker = `${30 + Math.random()}`.slice(0, 8);
  const t0 = performance.now();
  await expect(
    runTool(["sh", "-c", `(sleep ${marker}; echo late) & sleep ${marker}`], { timeoutMs: 300 }),
  ).rejects.toThrow(/did not finish within 300 ms/);
  expect(performance.now() - t0).toBeLessThan(300 + 1500);
  await Bun.sleep(100);
  const left = await runTool(["pgrep", "-f", `sleep ${marker}`], { timeoutMs: 5000 });
  expect(new TextDecoder().decode(left.stdout).trim()).toBe("");
});

test("a decode past its deadline is a retryable timeout, not a failure", async () => {
  const decoder = await FfmpegDecoder.create(spec.decode);
  const run = async () => {
    for await (const _ of decoder.frames([segment, segment, segment], plan, Deadline.after(200))) await Bun.sleep(50);
  };
  await expect(run()).rejects.toThrow(ReadTimedOut);
});

/** ffmpeg processes that are children of this test process. */
async function ffmpegCount(): Promise<number> {
  const r = await runTool(["pgrep", "-P", String(process.pid), "ffmpeg"], { timeoutMs: 5000 });
  return new TextDecoder().decode(r.stdout).trim().split("\n").filter(Boolean).length;
}
