// Engine refusals and failure statuses (no inference: every case ends before detection), and the CLI contract.

import { describe, expect, test } from "bun:test";
import { encodeSpec, type Spec, type ViewResult } from "@parallax/core";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Deadline } from "../src/deadline";
import { Engine } from "../src/engine";
import {
  CaptureIncomplete,
  EngineRefusal,
  FeedDown,
  FeedInconsistent,
  FootageMissing,
  ReadTimedOut,
  SourceUnreachable,
  WindowNotReady,
} from "../src/errors";
import type { Decoder, Detector, FrameGeometry, SegmentSource, ViewCheck } from "../src/pipeline";
import { validateSegment } from "../src/segment";
import { selectWindow, type SegmentInfo } from "../src/window";
import { goldenSpecs, loadGolden } from "./fixtures";

const ROOT = join(import.meta.dir, "../../..");
const MODELS = join(ROOT, "models");
const SPECS = await goldenSpecs(await loadGolden());
const tokyo = SPECS.models.get("640x640")!;
const SPEC_FILE = join(ROOT, SPECS.lock.dir, `${tokyo.hash}.json`);
const BLOBS = SPECS.blobsDir;
const TOKYO = "youtube:ErHJBXTmm2Q";
const variant = (edit: (s: Spec) => unknown) => encodeSpec(edit(structuredClone(tokyo.spec)));
const tmp = () => mkdtemp(join(tmpdir(), "parallax-engine-"));

describe("the engine refuses to run a spec this machine does not match", () => {
  test("ffmpeg major.minor", async () => {
    const spec = variant((s) => ({ ...s, decode: { ...s.decode, ffmpeg: "8.1" } }));
    await expect(Engine.create(spec, { modelsDir: MODELS, blobsDir: BLOBS })).rejects.toThrow(
      /ffmpeg 9\.0\.\d+ does not match the spec's ffmpeg 8\.1/,
    );
  });
  test("ORT version", async () => {
    const spec = variant((s) => ({ ...s, detector: { ...s.detector, ort: "1.30.0" } }));
    await expect(Engine.create(spec, { modelsDir: MODELS, blobsDir: BLOBS })).rejects.toThrow(EngineRefusal);
  });
  test("model bytes", async () => {
    const dir = await tmp();
    const sha = tokyo.spec.detector.sha256;
    await Bun.write(join(dir, "manifest.json"), await Bun.file(join(MODELS, "manifest.json")).text());
    const manifest = await Bun.file(join(MODELS, "manifest.json")).json();
    await Bun.write(join(dir, manifest[sha].file), "not the model");
    await expect(Engine.create(tokyo, { modelsDir: dir, blobsDir: BLOBS })).rejects.toThrow(
      /has sha256 [0-9a-f]{64}, the spec pins/,
    );
  });
  test("view blobs absent from the blobs directory", async () => {
    const spec = variant((s) => ({
      ...s,
      view: { ...s.view, identity: { ...s.view.identity, mask: "0".repeat(64), reference: "1".repeat(64) } },
    }));
    await expect(Engine.create(spec, { modelsDir: MODELS, blobsDir: await tmp() })).rejects.toThrow(
      /view blob .*0{64}\.bin does not exist/,
    );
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
const fetched = (s: SegmentInfo) => ({
  ...s,
  bytes: SEGMENT,
  payloadHash: validateSegment(SEGMENT, s, tokyo.spec.source.rung),
});

/** A source planning INDEX's window and fetching the Boston segment, failing as told. */
const fake = (opts: { plan?: Error; failAt?: { sq: number; error: Error } }): SegmentSource => ({
  description: "fake",
  locator: { platform: "youtube", id: "ErHJBXTmm2Q" },
  plan: async (range) => {
    if (opts.plan) throw opts.plan;
    const sel = selectWindow(INDEX, range);
    if (!sel.ok) throw new Error(sel.reason);
    return sel.segments;
  },
  fetch: async (s) => {
    if (s.sq === opts.failAt?.sq) throw opts.failAt.error;
    return fetched(s);
  },
});

describe("only positive evidence about the feed becomes a failed reading", async () => {
  const engine = await Engine.create(tokyo, { modelsDir: MODELS, blobsDir: BLOBS });

  test("feed_down has no segments", async () => {
    const r = await engine.read(START, fake({ plan: new FeedDown("YouTube reports post_live") }));
    expect(r).toMatchObject({
      status: "feed_down",
      segments: [],
      specHash: tokyo.hash,
      source: { platform: "youtube", id: "ErHJBXTmm2Q" },
    });
    expect(r.engine).toEqual({
      version: "0.4.0",
      ort: "1.31.1",
      ffmpeg: "9.0.2",
      modelSha256: tokyo.spec.detector.sha256,
    });
  });

  test("missing_segments carries no segments, whether found while planning or while fetching", async () => {
    const planning = await engine.read(START, fake({ plan: new FootageMissing("aged out") }));
    // The tracking range starts at START − 5 s, inside sq 502 (START − 6 s); sq 505 has aged out.
    const fetching = await engine.read(
      START,
      fake({ failAt: { sq: 505, error: new FootageMissing("sq 505 aged out") } }),
    );
    expect(planning).toMatchObject({ status: "missing_segments", segments: [] });
    expect(fetching).toEqual(planning);
  });

  test("failures that say nothing about the feed produce no reading", async () => {
    for (const error of [
      new SourceUnreachable("Sign in to confirm you're not a bot"),
      new WindowNotReady("live edge", START + 65_000),
      new FeedInconsistent("sq 510 at two times"),
      new CaptureIncomplete("510.ts absent"),
      new ReadTimedOut("ffmpeg decode was killed"),
    ]) {
      await expect(engine.read(START, fake({ plan: error }))).rejects.toBe(error);
      await expect(engine.read(START, fake({ failAt: { sq: 510, error } }))).rejects.toBe(error);
    }
  });
});

describe("assembled engines", () => {
  const identity = { version: "0.4.0", ort: "1.31.1", ffmpeg: "9.0.2", modelSha256: tokyo.spec.detector.sha256 };
  const { identity: id, aim } = tokyo.spec.view;
  const matching: ViewResult = {
    identity: { kind: id.kind, score: 1000, threshold: id.threshold },
    aim: {
      kind: aim.kind,
      measured: true,
      tx: 0,
      ty: 0,
      scale: 0,
      roll: 0,
      maxShift: aim.maxShift,
      maxScale: aim.maxScale,
      maxRoll: aim.maxRoll,
    },
  };
  const noView: ViewCheck = { check: async () => matching };
  const geometry: FrameGeometry = {
    crop: { x: 0, y: 0, w: 1, h: 1 },
    scale: { w: 1, h: 1 },
    pad: { w: 1, h: 1, gray: 0 },
    pixelFormat: "luma",
  };
  const detector: Detector = { geometry, detect: async () => [] };
  /** A decoder yielding `n` sampled frames whatever it is given. */
  const decoder = (n: number): Decoder => ({
    async *frames() {
      for (let k = 0; k < n; k++) yield { index: 3 * k, pixels: new Uint8Array(1) };
    },
  });

  test("refuse an identity that does not run the spec's pins, or is malformed, before any read", () => {
    expect(() => Engine.assemble(tokyo, { decoder: decoder(0), detector, viewCheck: noView, identity })).not.toThrow();
    for (const bad of [
      { ...identity, ffmpeg: "9.0" },
      { ...identity, ort: "1.30.0" },
      { ...identity, ffmpeg: "8.1.0" },
      { ...identity, modelSha256: "0".repeat(64) },
      { ...identity, version: "0.3" },
    ])
      expect(() => Engine.assemble(tokyo, { decoder: decoder(0), detector, viewCheck: noView, identity: bad })).toThrow(
        EngineRefusal,
      );
  });

  test("one deadline bounds the whole read: a stage that never returns ends it with ReadTimedOut", async () => {
    const never = new Promise<never>(() => {});
    const hung: Decoder = {
      async *frames() {
        yield await never;
      },
    };
    const hungSource: SegmentSource = { ...fake({}), fetch: () => never };
    const hungView: ViewCheck = { check: () => never };
    const cases = [
      [{ decoder: hung, detector, viewCheck: noView }, fake({}), /the detection decode did not finish/],
      [
        { decoder: decoder(720), detector: { geometry, detect: () => never }, viewCheck: noView },
        fake({}),
        /detection/,
      ],
      [{ decoder: decoder(720), detector, viewCheck: hungView }, fake({}), /the view check did not finish/],
      [{ decoder: decoder(720), detector, viewCheck: noView }, hungSource, /fetching sq 502 did not finish/],
    ] as const;
    for (const [parts, source, why] of cases) {
      const read = Engine.assemble(tokyo, { ...parts, identity }).read(START, source, Deadline.after(1000));
      // A read that ignores its deadline must fail this test, not hang it.
      const ended = await Promise.race([read.then(String, (e: unknown) => e), Bun.sleep(5000).then(() => "hung")]);
      expect(ended).toBeInstanceOf(ReadTimedOut);
      expect((ended as Error).message).toMatch(why);
    }
  });

  test("the view decides by core's rule over both checks: identity alone matching is a view_mismatch", async () => {
    const read = (view: ViewResult) =>
      Engine.assemble(tokyo, {
        decoder: decoder(720),
        detector,
        viewCheck: { check: async () => view },
        identity,
      }).read(START, fake({}));
    const moved: ViewResult = { ...matching, aim: { ...matching.aim, tx: aim.maxShift + 1 } as ViewResult["aim"] };
    const unmeasured: ViewResult = {
      ...matching,
      aim: { kind: aim.kind, measured: false, maxShift: aim.maxShift, maxScale: aim.maxScale, maxRoll: aim.maxRoll },
    };
    const lowIdentity: ViewResult = { ...matching, identity: { ...matching.identity, score: id.threshold - 1 } };
    for (const view of [moved, unmeasured, lowIdentity])
      expect(await read(view)).toMatchObject({ status: "view_mismatch", view, segments: expect.any(Array) });
    expect(await read(matching)).toMatchObject({ status: "ok", view: matching });
  });

  test("a decode that yields fewer or more frames than the segments hold is an error, not a reading", async () => {
    // The window's 36 segments of 2 s at 30 fps hold 2160 frames: 720 sampled at every 3rd.
    const read = (n: number) =>
      Engine.assemble(tokyo, { decoder: decoder(n), detector, viewCheck: noView, identity }).read(START, fake({}));
    expect((await read(720)).status).toBe("ok");
    await expect(read(719)).rejects.toThrow(/decoded 719 sampled frames, the segments hold 720/);
    await expect(read(721)).rejects.toThrow(/decoded 721/);
  });
});

/** read's arguments for the Tokyo fixture spec's window at 22:44:00Z. */
const READ = ["--spec", SPEC_FILE, "--start", "2026-12-03T22:44:00Z", "--source", TOKYO, "--blobs", BLOBS];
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

  test("read on a capture that lacks the window prints no reading (exit 66)", async () => {
    // A capture listing the window's segments without their files.
    const dir = await tmp();
    await Bun.write(
      join(dir, "index.json"),
      JSON.stringify({ source: { platform: "youtube", id: "ErHJBXTmm2Q" }, segments: INDEX }),
    );
    const r = await cli("read", ...READ, "--segments", dir);
    expect(r.code).toBe(66);
    expect(r.out).toBe("");
    expect(r.err).toMatch(/sq 502: .* not in the capture/);
    const partial = await tmp();
    await Bun.write(
      join(partial, "index.json"),
      JSON.stringify({ source: { platform: "youtube", id: "ErHJBXTmm2Q" }, segments: INDEX.slice(5) }),
    );
    expect((await cli("read", ...READ, "--segments", partial)).code).toBe(66);
  });

  test("read refuses a capture of another stream, or one that does not name its stream (exit 66)", async () => {
    const other = await tmp();
    await Bun.write(
      join(other, "index.json"),
      JSON.stringify({ source: { platform: "youtube", id: "DoUOrTJbIu4" }, segments: INDEX }),
    );
    const r = await cli("read", ...READ, "--segments", other);
    expect([r.code, r.out]).toEqual([66, ""]);
    expect(r.err).toMatch(/is a capture of youtube:DoUOrTJbIu4, not youtube:ErHJBXTmm2Q/);
    const unnamed = await tmp();
    await Bun.write(join(unnamed, "index.json"), JSON.stringify({ video: "ErHJBXTmm2Q", segments: INDEX }));
    const u = await cli("read", ...READ, "--segments", unnamed);
    expect([u.code, u.out]).toEqual([66, ""]);
  });

  test("read refuses a superseded spec by name (exit 78), not as an invalid one", async () => {
    const superseded = join(ROOT, "specs/b779fb27da5a7549d95ae757676e9dfdab1560cc8adb028b2b0351cee5df7f76.json");
    const r = await cli("read", "--spec", superseded, "--start", "2026-12-03T22:44:00Z", "--source", TOKYO);
    expect(r.code).toBe(78);
    expect(r.out).toBe("");
    expect(r.err).toMatch(/refusing: spec b779fb27\w+ is superseded: the Tokyo \(Yasukuni\) spec the live feed/);
  });

  test("read refuses a spec whose view blobs are not in --blobs (exit 78)", async () => {
    const dir = await tmp();
    const spec = variant((s) => ({
      ...s,
      view: { ...s.view, identity: { ...s.view.identity, mask: "0".repeat(64), reference: "1".repeat(64) } },
    }));
    await Bun.write(join(dir, `${spec.hash}.json`), spec.bytes);
    const file = join(dir, `${spec.hash}.json`);
    const r = await cli("read", "--spec", file, "--start", "2026-12-03T22:44:00Z", "--source", TOKYO, "--blobs", dir);
    expect(r.code).toBe(78);
    expect(r.out).toBe("");
    expect(r.err).toMatch(/refusing: view blob .*0{64}\.bin does not exist/);
  });

  test("read rejects a start that is not UTC ISO-8601", async () => {
    const r = await cli("read", "--spec", SPEC_FILE, "--start", "2026-12-03 22:44:00", "--source", TOKYO);
    expect(r.code).toBe(64);
    expect(r.out).toBe("");
  });

  test("read needs --source, a valid source locator: the stream is the round's, not the spec's (exit 64)", async () => {
    for (const source of [
      [],
      ["--source", "ErHJBXTmm2Q"],
      ["--source", "youtube:ErHJBXTmm2"],
      ["--source", "twitch:x"],
    ]) {
      const r = await cli("read", "--spec", SPEC_FILE, "--start", "2026-12-03T22:44:00Z", ...source);
      expect([r.code, r.out]).toEqual([64, ""]);
    }
  });
});
