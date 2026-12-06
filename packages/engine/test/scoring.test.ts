// What score.ts scores and refuses (src/scoring.ts): the committed held-out declaration and its pins, and each
// window's checks (the hand count against its window, its reading and its dump), on synthetic inputs and the dev
// window's metadata only.

import { describe, expect, test } from "bun:test";
import { detectionRecipeHash, evidenceRoot, fromHex, toHex } from "@parallax/core";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { firstSampled, sampledCount } from "../src/decode";
import { ENGINE_VERSION } from "../src/engine";
import { HandCount } from "../src/handcount";
import { DumpHeader, type Dump } from "../src/replay";
import {
  admitWindow,
  heldOutPins,
  HeldOutDeclaration,
  Manifest,
  ScoreRefusal,
  type PinnedWindow,
} from "../src/scoring";
import { goldenSpecs, loadGolden } from "./fixtures";

const DECLARATION = join(import.meta.dir, "../handcounts/held-out.json");
const committed = HeldOutDeclaration.parse(await Bun.file(DECLARATION).json());
const sha = (c: string) => c.repeat(64);

describe("the committed held-out declaration", () => {
  test("names exactly the nine held-out windows, by feed and start", () => {
    expect(committed.windows.map((w) => `${w.feed} ${w.start}`)).toEqual([
      "tokyo-yasukuni 2026-12-04T11:00:00Z",
      "tokyo-yasukuni 2026-12-04T12:00:00Z",
      "tokyo-yasukuni 2026-12-04T14:00:00Z",
      "tokyo-yasukuni 2026-12-04T15:00:00Z",
      "tokyo-yasukuni 2026-12-07T09:00:00Z",
      "tokyo-yasukuni 2026-12-07T10:00:00Z",
      "tokyo-yasukuni 2026-12-07T11:00:00Z",
      "jackson-town-square 2026-12-04T19:00:00Z",
      "jackson-town-square 2026-12-04T20:00:00Z",
    ]);
  });

  test("a window is declared once, and one with a truth file was captured", () => {
    const w = committed.windows[0]!;
    expect(() =>
      HeldOutDeclaration.parse({ ...committed, windows: [w, { ...w, start: "2026-12-04T20:00:00+09:00" }] }),
    ).toThrow(/declared once/);
    expect(() =>
      HeldOutDeclaration.parse({
        lock: null,
        unshipped: null,
        windows: [{ ...w, truthSha256: sha("a"), captureFailed: "x" }],
      }),
    ).toThrow(/was captured/);
  });

  test("the freeze is recorded: the calibrated lock by its bytes, and its feeds without a view as unshipped", async () => {
    const lockPath = "packages/engine/calibration/specs.lock.json";
    const bytes = await Bun.file(join(import.meta.dir, "../../..", lockPath)).bytes();
    expect(committed.lock).toEqual({
      path: lockPath,
      sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex"),
    });
    const lock = JSON.parse(new TextDecoder().decode(bytes)) as { unshipped: { name: string }[] };
    expect(committed.unshipped!.map((u) => u.feed)).toEqual(["jackson-town-square"]);
    expect(lock.unshipped.map((u) => u.name)).toEqual(["jackson-town-square"]);
  });

  test("the unshipped feeds are each declared once, and only declared feeds", () => {
    const why = "no view";
    expect(() =>
      HeldOutDeclaration.parse({
        ...committed,
        unshipped: [
          { feed: "jackson-town-square", why },
          { feed: "jackson-town-square", why },
        ],
      }),
    ).toThrow(/declared unshipped once/);
    expect(() => HeldOutDeclaration.parse({ ...committed, unshipped: [{ feed: "boston", why }] })).toThrow();
  });
});

describe("heldOutPins", () => {
  const lock = { path: "packages/engine/specs/lock.json", sha256: sha("1") };
  const read = (name: string, feed: "tokyo-yasukuni" | "jackson-town-square", start: string) => ({
    name,
    feed,
    start,
    reading: `${name}.reading.json`,
    dump: `${name}.jsonl.gz`,
    truth: `${name}.truth.json`,
  });
  const declared: HeldOutDeclaration = {
    lock,
    unshipped: [],
    windows: [
      { feed: "tokyo-yasukuni", start: "2026-12-04T11:00:00Z", truthSha256: sha("a"), captureFailed: null },
      { feed: "jackson-town-square", start: "2026-12-04T19:00:00Z", truthSha256: null, captureFailed: "no segments" },
    ],
  };
  const tokyo = read("t11", "tokyo-yasukuni", "2026-12-04T11:00:00Z");
  const failed = {
    name: "j19",
    feed: "jackson-town-square" as const,
    start: "2026-12-04T19:00:00Z",
    capture: "failed" as const,
  };
  const manifest = (windows: Manifest["windows"], lockPath = lock.path) => Manifest.parse({ lock: lockPath, windows });
  const truths = new Map([["t11", sha("a")]]);
  /** The pins under a lock whose unbuilt templates are `off` (by default the declaration's unshipped feeds). */
  const pins = (
    m: Manifest,
    d: HeldOutDeclaration = declared,
    lockSha = lock.sha256,
    t = truths,
    off: string[] = (d.unshipped ?? []).map((u) => u.feed),
  ) => heldOutPins(m, d, { sha256: lockSha, unshipped: off }, t);
  const refused = (f: () => unknown, why: RegExp) => {
    expect(f).toThrow(ScoreRefusal);
    expect(f).toThrow(why);
  };

  test("a manifest of dev windows only has no pins: the Jackson dev window under the test lock", () => {
    const dev = manifest(
      [read("jackson-dev", "jackson-town-square", "2026-12-04T17:30:00Z")],
      "packages/engine/test/specs/lock.json",
    );
    expect(
      heldOutPins(dev, committed, { sha256: sha("0"), unshipped: [] }, new Map([["jackson-dev", sha("0")]])),
    ).toBeNull();
  });

  test("the declared set, the declared lock and the declared truths: pinned, each window to its entry", () => {
    const p = pins(manifest([tokyo, failed]))!;
    expect([...p.keys()]).toEqual(["t11", "j19"]);
    expect(p.get("j19")!.captureFailed).toBe("no segments");
    // One instant, two spellings: the same window.
    expect(pins(manifest([{ ...tokyo, start: "2026-12-04T20:00:00+09:00" }, failed]))).not.toBeNull();
  });

  test("exactly the declared set: a held-out window beside another, or one left out, is refused", () => {
    refused(
      () => pins(manifest([tokyo, failed, read("dev", "tokyo-yasukuni", "2026-12-04T10:00:00Z")])),
      /scored alone/,
    );
    refused(
      () => pins(manifest([tokyo])),
      /leaves out declared held-out windows: jackson-town-square 2026-12-04T19:00:00Z/,
    );
    // Today's declaration: one held-out window alone is refused (the other eight are left out).
    refused(
      () => heldOutPins(manifest([tokyo]), committed, { sha256: lock.sha256, unshipped: [] }, truths),
      /leaves out declared held-out windows/,
    );
  });

  test("the lock: refused until recorded, and unless it is the declared one by path and bytes", () => {
    refused(() => pins(manifest([tokyo, failed]), { ...declared, lock: null }), /lock is not yet recorded/);
    refused(() => pins(manifest([tokyo, failed]), declared, sha("2")), /is not the declared/);
    refused(() => pins(manifest([tokyo, failed], "packages/engine/test/specs/lock.json")), /is not the declared/);
  });

  test("the truths: refused until recorded, and unless each file's sha256 is the declared one", () => {
    const unrecorded = { ...declared, windows: [{ ...declared.windows[0]!, truthSha256: null }, declared.windows[1]!] };
    refused(() => pins(manifest([tokyo, failed]), unrecorded), /t11: its truth file's sha256 is not yet recorded/);
    refused(
      () => pins(manifest([tokyo, failed]), declared, lock.sha256, new Map([["t11", sha("b")]])),
      /t11: its truth file has sha256 b+, the declaration a+/,
    );
  });

  test("the unshipped feeds: refused until recorded at the freeze", () => {
    refused(
      () => pins(manifest([tokyo, failed]), { ...declared, unshipped: null }),
      /unshipped feeds are not yet recorded/,
    );
  });

  test("the declared unshipped feeds are exactly the lock's feeds without a view", () => {
    const why = "no view in the final calibration";
    const j19 = {
      name: "j19",
      feed: "jackson-town-square" as const,
      start: "2026-12-04T19:00:00Z",
      shipped: false as const,
    };
    const notShipped = { ...declared, unshipped: [{ feed: "jackson-town-square" as const, why }] };
    // The lock leaves Jackson unbuilt, the declaration ships it; and the other way round.
    refused(
      () => pins(manifest([tokyo, failed]), declared, lock.sha256, truths, ["jackson-town-square"]),
      /the declaration's unshipped feeds \(none\) are not the lock's feeds without a view \(jackson-town-square\)/,
    );
    refused(
      () => pins(manifest([tokyo, j19]), notShipped, lock.sha256, truths, []),
      /unshipped feeds \(jackson-town-square\) are not the lock's feeds without a view \(none\)/,
    );
    // An unbuilt template that is no feed (the comparator) is not the declaration's to list.
    expect(pins(manifest([tokyo, failed]), declared, lock.sha256, truths, ["tokyo-yasukuni-640x640"])).not.toBeNull();
    expect(
      pins(manifest([tokyo, j19]), notShipped, lock.sha256, truths, ["jackson-town-square"])!.get("j19"),
    ).toMatchObject({ unshipped: why });
  });

  test("a feed not shipped: its windows listed as not shipped iff declared, needing no truth file", () => {
    const why = "no view in the final calibration: identity insufficient";
    const notShipped = { ...declared, unshipped: [{ feed: "jackson-town-square" as const, why }] };
    const j19 = {
      name: "j19",
      feed: "jackson-town-square" as const,
      start: "2026-12-04T19:00:00Z",
      shipped: false as const,
    };
    // Its declared captureFailed (or a truth sha256) does not matter: the feed is not shipped.
    const p = pins(manifest([tokyo, j19]), notShipped)!;
    expect(p.get("j19")).toMatchObject({ unshipped: why });
    expect(p.get("t11")).toMatchObject({ unshipped: null });
    // Listed any other way it is refused: read, or as a failed capture.
    refused(
      () => pins(manifest([tokyo, read("j19", "jackson-town-square", "2026-12-04T19:00:00Z")]), notShipped),
      /j19: jackson-town-square is not shipped \(no view in the final calibration: identity insufficient\)/,
    );
    refused(() => pins(manifest([tokyo, failed]), notShipped), /j19: jackson-town-square is not shipped/);
    // Not shipped without the declaration recording it: refused.
    refused(
      () => pins(manifest([tokyo, j19])),
      /j19: listed as not shipped, but the declaration does not record jackson-town-square unshipped/,
    );
    // Only the declared feed's windows: Tokyo ships.
    const t11 = { name: "t11", feed: "tokyo-yasukuni" as const, start: tokyo.start, shipped: false as const };
    refused(
      () => pins(manifest([t11, j19]), notShipped),
      /t11: listed as not shipped, but the declaration does not record tokyo-yasukuni unshipped/,
    );
  });

  test("a failed capture is listed iff the declaration records it", () => {
    refused(
      () => pins(manifest([tokyo, read("j19", "jackson-town-square", "2026-12-04T19:00:00Z")])),
      /records its capture as failed/,
    );
    const capturedBoth = {
      ...declared,
      windows: [declared.windows[0]!, { ...declared.windows[1]!, truthSha256: sha("c"), captureFailed: null }],
    };
    refused(() => pins(manifest([tokyo, failed]), capturedBoth), /j19: listed as a failed capture/);
  });
});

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
  const engine = {
    version: ENGINE_VERSION,
    ort: spec.detector.ort,
    ffmpeg: "9.0.2",
    modelSha256: spec.detector.sha256,
  };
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
  const admit = (
    files: { outcome?: unknown; truth?: HandCount; dump?: Dump | null } = {},
    win: Manifest["windows"][number] = w,
    declared?: PinnedWindow,
  ) =>
    admitWindow(
      win,
      encoded,
      {
        outcome: "outcome" in files ? files.outcome : reading,
        truth: files.truth ?? hand(),
        dump: "dump" in files ? files.dump! : dump,
      },
      declared,
      ENGINE_VERSION,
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
      () => admit({ outcome: { ...reading, window: { startMs: startMs + 60_000, lengthMs: 60_000 } } }),
      /its reading is of/,
    );
    refused(() => admit({ outcome: { ...reading, specHash: sha("e") } }), /does not follow tokyo-yasukuni's spec/);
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
    expect(admit({ outcome: failure, dump: null })).toEqual({
      kind: "excluded",
      name: "w",
      why: "missing_segments (a feed failure)",
    });
    refused(() => admit({ outcome: failure }), /has no footage, so no dump/);
  });

  test("an unread capture (CaptureIncomplete) is a reported exclusion, never an omission", () => {
    const unread = { capture: "incomplete", source, startMs, reason: "sq 104: 104.ts is not in the capture" };
    expect(admit({ outcome: unread, dump: null })).toEqual({
      kind: "excluded",
      name: "w",
      why: "capture incomplete: sq 104: 104.ts is not in the capture",
    });
    refused(() => admit({ outcome: unread }), /an unread capture has no dump/);
    refused(() => admit({ outcome: { ...unread, startMs: startMs + 60_000 }, dump: null }), /its reading is of/);
    refused(() => admit({ outcome: unread, truth: hand({ video: "3MUS7A8OTXo" }), dump: null }), /of video/);
  });

  test("a held-out window with a hand count is never excluded by the outcome its manifest names", () => {
    const entry = {
      feed: "tokyo-yasukuni" as const,
      start: w.start,
      truthSha256: sha("7"),
      captureFailed: null,
      unshipped: null,
    };
    const unread = { capture: "incomplete", source, startMs, reason: "anything at all" };
    const { value: _, view: __, metric: ___, ...base } = reading;
    const empty = { ...base, segments: [], evidenceRoot: toHex(evidenceRoot([])) };
    refused(() => admit({ outcome: unread, dump: null }, w, entry), /never excluded as an unread capture/);
    for (const status of ["missing_segments", "feed_down"])
      refused(
        () => admit({ outcome: { ...empty, status }, dump: null }, w, entry),
        new RegExp(`never excluded as a ${status} reading`),
      );
    expect(admit({}, w, entry).kind).toBe("scored");
  });

  test("a held-out hand count is version 2: a version 1 file, whose anchors all read as seen, is refused", () => {
    const entry = {
      feed: "tokyo-yasukuni" as const,
      start: w.start,
      truthSha256: sha("7"),
      captureFailed: null,
      unshipped: null,
    };
    const v1 = HandCount.parse({
      window: { feed: "tokyo-yasukuni", start: w.start },
      footage: { video: source.id, firstPdtMs, fps: 30 },
      slitscans: [{ file: "slit-0s.png", sha256: sha("5") }],
      vehicles: [{ frame: 900, dir: 1, class: "car", lane: "right", note: "" }],
      adjudications: [],
    });
    refused(() => admit({ truth: v1 }, w, entry), /a held-out hand count is version 2/);
    expect(admit({ truth: v1 }).kind).toBe("scored");
  });

  test("a failed capture is excluded only as declared", () => {
    const failed = { name: "w", feed: "tokyo-yasukuni" as const, start: w.start, capture: "failed" as const };
    const entry = {
      feed: "tokyo-yasukuni" as const,
      start: w.start,
      truthSha256: null,
      captureFailed: "fetch failed",
      unshipped: null,
    };
    expect(admit({}, failed, entry)).toEqual({
      kind: "excluded",
      name: "w",
      why: "capture failed: fetch failed (declared)",
    });
    refused(() => admit({}, failed), /only as the held-out declaration records it/);
  });

  test("a window of a feed not shipped is excluded as such, only as declared, with no spec, truth or reading", () => {
    const off = { name: "w", feed: "jackson-town-square" as const, start: w.start, shipped: false as const };
    const why = "no view in the final calibration";
    const entry = { feed: "jackson-town-square" as const, start: w.start, truthSha256: null, captureFailed: null };
    const none = { outcome: null, truth: null, dump: null };
    expect(admitWindow(off, undefined, none, { ...entry, unshipped: why }, ENGINE_VERSION)).toEqual({
      kind: "excluded",
      name: "w",
      why: `feed not shipped (no view): ${why} (declared)`,
    });
    refused(
      () => admitWindow(off, undefined, none, undefined, ENGINE_VERSION),
      /excluded as not shipped only as the held-out/,
    );
    refused(
      () => admitWindow(off, undefined, none, { ...entry, unshipped: null }, ENGINE_VERSION),
      /only as the held-out/,
    );
    // A read window of an unshipped feed is never counted; any other window needs its feed's spec.
    refused(
      () => admit({}, w, { ...entry, feed: "tokyo-yasukuni", unshipped: why }),
      /is not shipped: its windows are never counted/,
    );
    refused(
      () => admitWindow(w, undefined, { outcome: reading, truth: hand(), dump }, undefined, ENGINE_VERSION),
      /the lock has no feed tokyo-yasukuni/,
    );
  });

  test("score.ts end to end: a dev manifest is scored unpinned, an unread capture excluded; a held-out one refused", async () => {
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
    const later = "2026-12-03T23:44:00Z";
    await put("u.json", {
      capture: "incomplete",
      source,
      startMs: startMs + 3_600_000,
      reason: "sq 9: 9.ts is not in the capture",
    });
    await put("u-truth.json", { ...hand({ start: later, firstPdtMs: firstPdtMs + 3_600_000 }), vehicles: [] });
    const lock = "packages/engine/test/specs/lock.json";
    await put("dev.json", {
      lock,
      windows: [
        { ...w, name: "dev", reading: "r.json", dump: "d.jsonl.gz", truth: "t.json" },
        { ...w, name: "dev-unread", start: later, reading: "u.json", dump: null, truth: "u-truth.json" },
      ],
    });
    await put("held.json", {
      lock,
      windows: [
        { ...w, name: "t11", start: "2026-12-04T11:00:00Z", reading: "r.json", dump: "d.jsonl.gz", truth: "t.json" },
      ],
    });
    const score = (manifest: string) =>
      Bun.spawnSync(["bun", join(import.meta.dir, "../scripts/score.ts"), "--manifest", join(dir, manifest)]);
    const dev = score("dev.json");
    const out = dev.stdout.toString();
    expect(dev.exitCode, dev.stderr.toString()).toBe(0);
    expect(out).toContain("dev: no declared held-out window, so no held-out pins");
    expect(out).toContain("excluded dev-unread: capture incomplete: sq 9: 9.ts is not in the capture");
    expect(out).toContain("dev: 0 (0/0) vs hand 1 (1/0)");
    expect(out).toContain("minimums: 1 scored windows (≥ 6; 1 excluded)");
    const held = score("held.json");
    expect(held.exitCode).toBe(65);
    expect(held.stderr.toString()).toMatch(
      /^score: the manifest leaves out declared held-out windows: tokyo-yasukuni 2026-12-04T12:00:00Z/,
    );
    await rm(dir, { recursive: true });
  });
});
