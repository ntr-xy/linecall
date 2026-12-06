// What score.ts scores and refuses (src/scoring.ts): each window's checks (the hand count against its window, its
// reading and its dump), on synthetic inputs only.

import { describe, expect, test } from "bun:test";
import { detectionRecipeHash, evidenceRoot, fromHex, toHex } from "@parallax/core";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { firstSampled, sampledCount } from "../src/decode";
import { HandCount } from "../src/handcount";
import { DumpHeader, type Dump } from "../src/replay";
import { admitWindow, ScoreRefusal } from "../src/scoring";
import { goldenSpecs, loadGolden } from "./fixtures";

const sha = (c: string) => c.repeat(64);

describe("admitWindow: each window scored, excluded or refused", async () => {
  const encoded = (await goldenSpecs(await loadGolden())).primary;
  const spec = encoded.spec;
  const startMs = 1796337840000; // 2026-12-03T22:44:00Z
  const firstPdtMs = startMs - 5567;
  const segments = Array.from({ length: 15 }, (_, i) => ({
    sq: 100 + i,
    pdtMs: firstPdtMs + 5000 * i,
    durMs: 5000,
    payloadHash: (i + 1).toString(16).padStart(2, "0").repeat(32),
  }));
  const root = toHex(evidenceRoot(segments.map((s) => ({ ...s, payloadHash: fromHex(s.payloadHash) }))));
  const engine = { version: "0.3.0", ort: spec.detector.ort, ffmpeg: "9.0.2", modelSha256: spec.detector.sha256 };
  const source = { platform: "youtube" as const, id: "ErHJBXTmm2Q" };
  const reading = {
    schema: 2,
    specHash: encoded.hash,
    source,
    window: { startMs, lengthMs: 60_000 },
    segments,
    evidenceRoot: root,
    engine,
    status: "ok",
    value: 0,
    view: {
      identity: { kind: "sobel_orientation_v1", score: 900, threshold: spec.view.identity.threshold },
      aim: { kind: "edge_alignment_v1", measured: true, tx: 0, ty: 0, scale: 0, roll: 0, ...tolerances() },
    },
    metric: { kind: "line_crossing", events: [] },
  };
  function tolerances() {
    const { maxShift, maxScale, maxRoll } = spec.view.aim;
    return { maxShift, maxScale, maxRoll };
  }
  const first = firstSampled(firstPdtMs, 30, 3);
  const dump: Dump = {
    header: DumpHeader.parse({
      recipe: sha("d"),
      source,
      startMs,
      firstPdtMs,
      fps: 30,
      firstSampled: first,
      sampleEvery: 3,
      frames: sampledCount(15 * 150, first, 3),
      engine,
      platform: "darwin-arm64",
      reading: { spec: encoded.hash, value: 0, evidenceRoot: root },
    }),
    rows: [],
    sha256: "",
    rowsSha256: "",
  };
  const hand = (
    patch: { feed?: string; start?: string; video?: string; firstPdtMs?: number; fps?: number; frame?: number } = {},
  ) =>
    HandCount.parse({
      version: 2,
      window: { feed: patch.feed ?? "tokyo-yasukuni", start: patch.start ?? "2026-12-03T22:44:00Z" },
      footage: { video: patch.video ?? source.id, firstPdtMs: patch.firstPdtMs ?? firstPdtMs, fps: patch.fps ?? 30 },
      slitscans: [{ file: "slit-0s.png", sha256: sha("5") }],
      vehicles: [{ frame: patch.frame ?? 900, dir: 1, class: "car", lane: "right", anchor: "seen", note: "" }],
      adjudications: [],
    });
  const w = {
    name: "w",
    feed: "tokyo-yasukuni" as const,
    start: "2026-12-03T22:44:00Z",
    reading: "r",
    dump: "d",
    truth: "t",
  };
  const admit = (files: { reading?: unknown; truth?: HandCount; dump?: Dump | null } = {}) =>
    admitWindow(
      w,
      encoded,
      {
        reading: "reading" in files ? files.reading : reading,
        truth: files.truth ?? hand(),
        dump: "dump" in files ? files.dump! : dump,
      },
      "0.3.0",
    );
  const refused = (f: () => unknown, why: RegExp) => {
    expect(f).toThrow(ScoreRefusal);
    expect(f).toThrow(why);
  };

  test("a consistent window is scored, its truth timed by the frame clock", () => {
    const a = admit();
    expect(a.kind).toBe("scored");
    if (a.kind === "scored") expect(a.truth).toEqual([{ tMs: 24433, dir: 1 }]); // −5567 + 900 · 1000 / 30
  });

  test("a hand count of another feed or start is refused", () => {
    refused(() => admit({ truth: hand({ feed: "jackson-town-square" }) }), /its hand count is of jackson-town-square/);
    refused(
      () => admit({ truth: hand({ start: "2026-12-03T22:45:00Z" }) }),
      /its hand count is of tokyo-yasukuni 2026-12-03T22:45:00Z/,
    );
  });

  test("a hand count of another video is refused", () => {
    refused(() => admit({ truth: hand({ video: "3MUS7A8OTXo" }) }), /its hand count is of video 3MUS7A8OTXo/);
  });

  test("a hand count of other footage (first PDT or fps) than the dump's is refused", () => {
    refused(() => admit({ truth: hand({ firstPdtMs: firstPdtMs + 33 }) }), /first PDT, fps/);
    refused(() => admit({ truth: hand({ fps: 25 }) }), /first PDT, fps/);
  });

  test("a vehicle whose anchor row is outside [0, 60 s) is refused, at both edges", () => {
    // Frame 167 is at −0.33 ms (floored to −1), 168 at 33 ms; frame 1967 at 59999.67 ms, 1968 at 60033 ms.
    expect(admit({ truth: hand({ frame: 168 }) }).kind).toBe("scored");
    expect(admit({ truth: hand({ frame: 1967 }) }).kind).toBe("scored");
    refused(() => admit({ truth: hand({ frame: 167 }) }), /anchor row is outside the window/);
    refused(() => admit({ truth: hand({ frame: 1968 }) }), /anchor row is outside the window/);
  });

  test("a reading of another start, or not following the spec, is refused", () => {
    refused(
      () => admit({ reading: { ...reading, window: { startMs: startMs + 60_000, lengthMs: 60_000 } } }),
      /its reading is of/,
    );
    refused(() => admit({ reading: { ...reading, specHash: sha("e") } }), /does not follow tokyo-yasukuni's spec/);
  });

  test("a dump that is not the reading's count is refused", () => {
    refused(
      () => admit({ dump: { ...dump, header: { ...dump.header, startMs: startMs + 1000 } } }),
      /its dump cannot be scored: its window starts/,
    );
    refused(() => admit({ dump: null }), /w: a ok reading needs its dump/);
  });

  test("a feed failure is excluded and has no dump", () => {
    const { value: _, view: __, metric: ___, ...base } = reading;
    const failure = { ...base, status: "missing_segments", segments: [], evidenceRoot: toHex(evidenceRoot([])) };
    expect(admit({ reading: failure, dump: null })).toEqual({
      kind: "excluded",
      name: "w",
      why: "missing_segments (a feed failure)",
    });
    refused(() => admit({ reading: failure }), /has no footage, so no dump/);
  });

  test("score.ts end to end: a manifest is scored", async () => {
    const dir = await mkdtemp(join(tmpdir(), "score-"));
    const put = (file: string, v: unknown) => Bun.write(join(dir, file), JSON.stringify(v));
    // A dump the replay accepts: the spec's recipe, every sampled frame empty, so the reading's value 0 replays.
    const header = { ...dump.header, recipe: detectionRecipeHash(spec) };
    const lines = [header, ...Array.from({ length: header.frames }, (_, k) => ({ f: first + 3 * k, c: [] }))];
    await Bun.write(
      join(dir, "d.jsonl.gz"),
      Bun.gzipSync(new TextEncoder().encode(lines.map((l) => JSON.stringify(l)).join("\n") + "\n")),
    );
    await put("r.json", reading);
    await put("t.json", hand());
    const lock = "packages/engine/test/specs/lock.json";
    await put("dev.json", {
      lock,
      windows: [{ ...w, name: "dev", reading: "r.json", dump: "d.jsonl.gz", truth: "t.json" }],
    });
    const score = (manifest: string) =>
      Bun.spawnSync(["bun", join(import.meta.dir, "../scripts/score.ts"), "--manifest", join(dir, manifest)]);
    const dev = score("dev.json");
    const out = dev.stdout.toString();
    expect(dev.exitCode, dev.stderr.toString()).toBe(0);
    expect(out).toContain("dev: 0 (0/0) vs hand 1 (1/0)");
    expect(out).toContain("minimums: 1 windows (≥ 6)");
    await rm(dir, { recursive: true });
  });
});
