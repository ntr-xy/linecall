// Engine refusals and failure statuses (no inference: every case ends before detection), and the CLI contract.

import { describe, expect, test } from "bun:test";
import { decodeSpec, encodeSpec, ReadingV1, type Spec } from "@parallax/core";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../src/engine";
import { EngineRefusal, FeedUnavailable, SegmentUnavailable } from "../src/errors";
import type { SegmentSource } from "../src/pipeline";
import { validateSegment } from "../src/segment";
import type { SegmentInfo } from "../src/window";

const ROOT = join(import.meta.dir, "../../..");
const MODELS = join(ROOT, "models");
const SPEC_FILE = join(ROOT, "specs/b779fb27da5a7549d95ae757676e9dfdab1560cc8adb028b2b0351cee5df7f76.json");
const tokyo = decodeSpec(await Bun.file(SPEC_FILE).bytes());
const variant = (edit: (s: Spec) => unknown) => encodeSpec(edit(structuredClone(tokyo.spec)));
const tmp = () => mkdtemp(join(tmpdir(), "parallax-engine-"));

describe("the engine refuses to run a spec this machine does not match", () => {
  test("ffmpeg major.minor", async () => {
    const spec = variant((s) => ({ ...s, decode: { ...s.decode, ffmpeg: "8.1" } }));
    await expect(Engine.create(spec, { modelsDir: MODELS })).rejects.toThrow(
      /ffmpeg 9\.0\.\d+ does not match the spec's ffmpeg 8\.1/,
    );
  });
  test("ORT version", async () => {
    const spec = variant((s) => ({ ...s, detector: { ...s.detector, ort: "1.30.0" } }));
    await expect(Engine.create(spec, { modelsDir: MODELS })).rejects.toThrow(EngineRefusal);
  });
  test("model bytes", async () => {
    const dir = await tmp();
    const sha = tokyo.spec.detector.sha256;
    await Bun.write(join(dir, "manifest.json"), await Bun.file(join(MODELS, "manifest.json")).text());
    const manifest = await Bun.file(join(MODELS, "manifest.json")).json();
    await Bun.write(join(dir, manifest[sha].file), "not the model");
    await expect(Engine.create(tokyo, { modelsDir: dir })).rejects.toThrow(/has sha256 [0-9a-f]{64}, the spec pins/);
  });
  test("an unimplemented view kind", async () => {
    const spec = variant((s) => ({
      ...s,
      view: { kind: "sobel_orientation_v1", mask: "0".repeat(64), reference: "1".repeat(64), threshold: 700 },
    }));
    await expect(Engine.create(spec, { modelsDir: MODELS })).rejects.toThrow(/does not implement view kind/);
  });
});

// A real whole segment: 2 s at 30 fps (vectors/mpegts).
const SEGMENT = await Bun.file(join(ROOT, "vectors/mpegts/boston-4849211-itag95-whole.mpegts")).bytes();
const START = Date.parse("2026-12-03T22:44:00Z");
/** 2 s segments from 10 s before the window to 10 s after it. */
const INDEX: SegmentInfo[] = Array.from({ length: 40 }, (_, i) => ({
  sq: 500 + i,
  pdtMs: START - 10_000 + 2000 * i,
  durMs: 2000,
}));

const fake = (opts: { index?: () => SegmentInfo[]; failAt?: number }): SegmentSource => ({
  description: "fake",
  index: async () => (opts.index ?? (() => INDEX))(),
  fetch: async (s) => {
    if (s.sq === opts.failAt) throw new SegmentUnavailable(`sq ${s.sq}: HTTP 404`);
    return { ...s, bytes: SEGMENT, payloadHash: validateSegment(SEGMENT, s, tokyo.spec.source.rung) };
  },
});

describe("feed failures become reading statuses", async () => {
  const engine = await Engine.create(tokyo, { modelsDir: MODELS });

  test("an unreachable feed is feed_down with no segments", async () => {
    const r = await engine.read(
      START,
      fake({
        index: () => {
          throw new FeedUnavailable("offline");
        },
      }),
    );
    expect(r).toMatchObject({ status: "feed_down", segments: [], specHash: tokyo.hash });
    expect(r.engine).toEqual({
      version: "0.1.0",
      ort: "1.31.1",
      ffmpeg: expect.stringMatching(/^9\.0\.\d+$/),
      modelSha256: tokyo.spec.detector.sha256,
    });
  });

  test("footage the source no longer has is missing_segments, before anything is fetched", async () => {
    const r = await engine.read(START, fake({ index: () => INDEX.slice(5) }));
    expect(r).toMatchObject({ status: "missing_segments", segments: [] });
  });

  test("a segment that cannot be fetched is missing_segments over what was fetched", async () => {
    // The tracking range starts at START − 5 s, inside sq 502 (START − 6 s); sq 505 fails.
    const r = await engine.read(START, fake({ failAt: 505 }));
    expect(r.status).toBe("missing_segments");
    expect(r.segments.map((s) => s.sq)).toEqual([502, 503, 504]);
    expect(r.segments[0]).toMatchObject({ pdtMs: START - 6000, durMs: 2000 });
  });

  test("a feed that stopped and restarted inside the window is feed_down", async () => {
    // A 3 s hole in the timeline at sq 520.
    const restarted = INDEX.map((s) => (s.sq >= 520 ? { ...s, pdtMs: s.pdtMs + 3000 } : s));
    const r = await engine.read(START, fake({ index: () => restarted }));
    expect(r).toMatchObject({ status: "feed_down", segments: [] });
  });
});

const cli = async (...args: string[]) => {
  const p = Bun.spawn(["bun", join(import.meta.dir, "../src/cli.ts"), ...args], { stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out, err, code };
};

describe("cli", () => {
  test("spec add stores the canonical bytes under their hash (vectors/spec_hash.json)", async () => {
    const vectors = await Bun.file(join(ROOT, "vectors/spec_hash.json")).json();
    const v = vectors.valid.find((x: { name: string }) => x.name === "tokyo-yasukuni v1");
    const dir = await tmp();
    const input = join(dir, "tokyo.json");
    await Bun.write(input, JSON.stringify(JSON.parse(v.canonical), null, 4)); // any formatting
    const r = await cli("spec", "add", input, "--dir", join(dir, "specs"));
    expect(r.code).toBe(0);
    expect(r.out).toBe(`${v.hash}\n`);
    expect(await Bun.file(join(dir, "specs", `${v.hash}.json`)).text()).toBe(v.canonical);
  });

  test("spec add refuses an invalid spec", async () => {
    const dir = await tmp();
    await Bun.write(join(dir, "bad.json"), JSON.stringify({ ...tokyo.spec, consensus: { quorum: 2 } }));
    const r = await cli("spec", "add", join(dir, "bad.json"), "--dir", dir);
    expect(r.code).toBe(1);
  });

  test("read prints one schema-valid Reading for a failed window", async () => {
    // A capture listing the window's segments without their files.
    const dir = await tmp();
    await Bun.write(
      join(dir, "index.json"),
      JSON.stringify({ video: tokyo.spec.source.video, segments: INDEX.map((s) => ({ ...s, durMs: 2000 })) }),
    );
    const r = await cli("read", "--spec", SPEC_FILE, "--start", "2026-12-03T22:44:00Z", "--segments", dir);
    expect(r.code).toBe(0);
    expect(r.out.endsWith("\n")).toBe(true);
    expect(ReadingV1.parse(JSON.parse(r.out))).toMatchObject({ status: "missing_segments", segments: [] });
    expect(r.err).toMatch(/missing_segments: sq 502: .* not in the capture/);
  });

  test("read rejects a start that is not UTC ISO-8601", async () => {
    const r = await cli("read", "--spec", SPEC_FILE, "--start", "2026-12-03 22:44:00");
    expect(r.code).toBe(64);
    expect(r.out).toBe("");
  });
});
