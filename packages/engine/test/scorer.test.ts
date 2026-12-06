// The held-out scorer (src/replay.ts): a direction-agnostic maximum matching of counted events to hand-counted crossings
// (the gate), a per-direction one (wrong directions, reported), the tolerance derived from the spec, and the
// pre-declared pass rule with the protocol's minimums.

import { describe, expect, test } from "bun:test";
import { detectionRecipeHash, type Reading } from "@parallax/core";
import { firstSampled, sampledCount } from "../src/decode";
import {
  compareToTruth,
  DumpHeader,
  dumpIssues,
  matchMsOf,
  MIN_VEHICLES,
  MIN_WINDOWS,
  verdictOf,
  type ScoreError,
  type TruthEvent,
} from "../src/replay";
import { goldenSpecs, loadGolden } from "./fixtures";

const primary = (await goldenSpecs(await loadGolden())).primary.spec;
type Ev = { tMs: number; dir: 1 | -1 };

describe("compareToTruth", () => {
  test("pairs as many events as possible (the review counterexample: greedy nearest gave a miss and an extra)", () => {
    // Two down vehicles 350 ms apart in different lanes; each counted event is within 300 ms of a hand crossing.
    // Nearest-first pairs 1000 with 1050 and strands 1100 from 700.
    const events: Ev[] = [
      { tMs: 1000, dir: 1 },
      { tMs: 1100, dir: 1 },
    ];
    const truth: TruthEvent[] = [
      { tMs: 700, dir: 1 },
      { tMs: 1050, dir: 1 },
    ];
    expect(compareToTruth(events, truth, 350)).toEqual([]);
  });

  test("as many pairs as an exhaustive maximum matching, regardless of direction; as few across directions as any", () => {
    // Park–Miller: every product stays below 2^53, so no low bits are lost (an LCG with a larger multiplier in floats
    // returned 0 for rand(2) almost always, and the instances were nearly all of one direction).
    let seed = 12345;
    const rand = (n: number) => {
      seed = (seed * 16807) % 2147483647;
      return seed % n;
    };
    // Kuhn's augmenting paths from an empty matching: an independent maximum bipartite matching.
    const maximum = (es: Ev[], ts: Ev[], m: number) => {
      const owner = new Array<number>(ts.length).fill(-1);
      const augment = (e: number, seen: Set<number>): boolean => {
        for (let t = 0; t < ts.length; t++) {
          if (Math.abs(es[e]!.tMs - ts[t]!.tMs) > m || seen.has(t)) continue;
          seen.add(t);
          if (owner[t] === -1 || augment(owner[t]!, seen)) {
            owner[t] = e;
            return true;
          }
        }
        return false;
      };
      return es.filter((_, e) => augment(e, new Set())).length;
    };
    // Exhaustively: the most pairs any matching has, and the fewest of them across directions among those.
    const cheapestMaximum = (es: Ev[], ts: Ev[], m: number): [number, number] => {
      const memo = new Map<string, [number, number]>();
      const go = (k: number, used: number): [number, number] => {
        if (k === es.length) return [0, 0];
        const key = `${k} ${used}`;
        if (memo.has(key)) return memo.get(key)!;
        let best = go(k + 1, used);
        for (let t = 0; t < ts.length; t++) {
          if (used & (1 << t) || Math.abs(es[k]!.tMs - ts[t]!.tMs) > m) continue;
          const [pairs, across] = go(k + 1, used | (1 << t));
          const cand: [number, number] = [pairs + 1, across + (es[k]!.dir === ts[t]!.dir ? 0 : 1)];
          if (cand[0] > best[0] || (cand[0] === best[0] && cand[1] < best[1])) best = cand;
        }
        memo.set(key, best);
        return best;
      };
      return go(0, 0);
    };
    const random = (): Ev[] =>
      Array.from({ length: 1 + rand(7) }, () => ({ tMs: rand(3000), dir: rand(2) ? 1 : -1 }) as Ev);
    const sameDir = (xs: Ev[], dir: 1 | -1) => xs.filter((x) => x.dir === dir);
    let mixed = 0;
    for (let k = 0; k < 3000; k++) {
      const es = random();
      const ts = random();
      const errors = compareToTruth(es, ts, 350);
      const count = (kind: ScoreError["kind"]) => errors.filter((e) => e.kind === kind).length;
      const all = maximum(es, ts, 350);
      const directed = maximum(sameDir(es, 1), sameDir(ts, 1), 350) + maximum(sameDir(es, -1), sameDir(ts, -1), 350);
      const instance = JSON.stringify({ es, ts });
      expect(es.length - count("extra"), instance).toBe(all);
      expect(ts.length - count("miss"), instance).toBe(all);
      expect(cheapestMaximum(es, ts, 350), instance).toEqual([all, count("wrong_direction")]);
      expect(count("wrong_direction"), instance).toBeGreaterThanOrEqual(all - directed);
      mixed += Number(es.some((e) => e.dir === 1) && es.some((e) => e.dir === -1));
    }
    // The instances do mix directions, so the fewest-across property is exercised.
    expect(mixed).toBeGreaterThan(1000);
  });

  test("among maximum matchings, the gate takes one with the fewest pairs across directions", () => {
    // Pairing every event across directions is also maximum here (two pairs); the cheapest pairs the up event with the
    // up crossing, so only the down event at 1000 goes across.
    const events: Ev[] = [
      { tMs: 1000, dir: 1 },
      { tMs: 900, dir: -1 },
    ];
    const truth: Ev[] = [
      { tMs: 950, dir: -1 },
      { tMs: 600, dir: 1 },
      { tMs: 1300, dir: -1 },
    ];
    const errors = compareToTruth(events, truth, 350);
    expect(errors.filter((e) => e.kind === "wrong_direction")).toEqual([
      { kind: "wrong_direction", tMs: 1000, dir: 1 },
    ]);
    expect(errors.filter((e) => e.kind === "miss")).toEqual([{ kind: "miss", tMs: 600, dir: 1 }]);
    expect(errors.filter((e) => e.kind === "extra")).toEqual([]);
  });

  test("the gate is direction-agnostic: a two-stage matching's miss and extra are wrong directions", () => {
    const err = (kind: ScoreError["kind"], tMs: number, dir: 1 | -1) => ({ kind, tMs, dir });
    // The 2026-12-05 amendment's example: pairing the downs first (1000 with 1300) strands the up event at 1500 and the
    // up crossing at 700; both events have a crossing in reach, so nothing gates. The only maximum matching pairs the
    // down event with the up crossing and the up event with the down crossing: both are wrong directions (2026-12-06;
    // the 2026-12-05 count, |gate| − |direction|, said one).
    const events: Ev[] = [
      { tMs: 1000, dir: 1 },
      { tMs: 1500, dir: -1 },
    ];
    const truth: TruthEvent[] = [
      { tMs: 700, dir: -1 },
      { tMs: 1300, dir: 1 },
    ];
    expect(compareToTruth(events, truth, 350)).toEqual([
      err("wrong_direction", 1000, 1),
      err("wrong_direction", 1500, -1),
    ]);
  });

  test("a wrong direction is the event the gate pairs across directions, not one it re-paired along the way", () => {
    const err = (kind: ScoreError["kind"], tMs: number, dir: 1 | -1) => ({ kind, tMs, dir });
    // The downs pair 1000 with 1100 first; the down event at 1200 reaches only 1100, so the gate re-pairs 1000 with the
    // up crossing at 700 and 1200 with 1100. The pair across directions is 1000's, not 1200's.
    const events: Ev[] = [
      { tMs: 1000, dir: 1 },
      { tMs: 1200, dir: 1 },
    ];
    const truth: TruthEvent[] = [
      { tMs: 700, dir: -1 },
      { tMs: 1100, dir: 1 },
    ];
    expect(compareToTruth(events, truth, 350)).toEqual([err("wrong_direction", 1000, 1)]);
  });

  test("directions: a same-direction pair stands; an event paired only across directions is a wrong direction", () => {
    const err = (kind: ScoreError["kind"], tMs: number, dir: 1 | -1) => ({ kind, tMs, dir });
    // The up crossing at 1100 is not taken by the down event, which has its own crossing.
    expect(
      compareToTruth(
        [{ tMs: 1000, dir: 1 }],
        [
          { tMs: 1000, dir: 1 },
          { tMs: 1100, dir: -1 },
        ],
        350,
      ),
    ).toEqual([err("miss", 1100, -1)]);
    expect(compareToTruth([{ tMs: 1000, dir: -1 }], [{ tMs: 1200, dir: 1 }], 350)).toEqual([
      err("wrong_direction", 1000, -1),
    ]);
    expect(compareToTruth([{ tMs: 1000, dir: -1 }], [{ tMs: 1400, dir: 1 }], 350)).toEqual([
      err("extra", 1000, -1),
      err("miss", 1400, 1),
    ]);
    // The tolerance is inclusive.
    expect(compareToTruth([{ tMs: 1000, dir: 1 }], [{ tMs: 1350, dir: 1 }], 350)).toEqual([]);
  });
});

test("the tolerance for the primary spec: ((maxAgeSamples + 1) · sampleEvery + 1) frames, rounded up to a ms", () => {
  expect(matchMsOf(primary)).toBe(534);
});

describe("verdictOf: each window within ±1, pooled misses and extras ≤ 2%", () => {
  const miss = { kind: "miss" as const, tMs: 0, dir: 1 as const };
  const extra = { kind: "extra" as const, tMs: 0, dir: 1 as const };
  const wrong = { kind: "wrong_direction" as const, tMs: 0, dir: 1 as const };
  const window = (value: number, hand: number, errors: ScoreError[] = []) => ({ window: "w", value, hand, errors });
  test("±1 passes a window, ±2 fails it", () => {
    expect(verdictOf([window(51, 50, [extra])]).pass).toBe(true);
    expect(verdictOf([window(49, 50, [miss])]).pass).toBe(true);
    expect(verdictOf([window(48, 50, [miss, miss])]).pass).toBe(false);
  });
  test("2% of the pooled hand count passes, one error more fails; wrong directions do not gate", () => {
    // A miss and an extra cancel in a window's count but both count against the pooled rule.
    expect(verdictOf([window(50, 50, [miss, extra]), window(50, 50)]).pooled).toEqual({
      errors: 2,
      vehicles: 100,
      pass: true,
    });
    const over = verdictOf([window(50, 50, [miss, extra]), window(49, 50, [miss])]);
    expect(over.windows.every((w) => w.pass)).toBe(true);
    expect(over.pass).toBe(false);
    const v = verdictOf([window(50, 50, [wrong, wrong, wrong])]);
    expect(v.pass).toBe(true);
    expect(v.wrongDirections).toBe(3);
  });
  test("no hand-counted vehicles is no pass", () => {
    expect(verdictOf([]).pass).toBe(false);
  });
  test("fewer than 6 windows or 250 hand-counted vehicles is underpowered, and still judged", () => {
    expect([MIN_WINDOWS, MIN_VEHICLES]).toEqual([6, 250]);
    const windows = (n: number, hand: number) => Array.from({ length: n }, () => window(hand, hand));
    expect(verdictOf(windows(6, 42))).toMatchObject({ pass: true, underpowered: false }); // 252 vehicles
    expect(verdictOf(windows(5, 60))).toMatchObject({ pass: true, underpowered: true });
    expect(verdictOf(windows(6, 41))).toMatchObject({ pass: true, underpowered: true }); // 246 vehicles
  });
});

describe("dumpIssues: a held-out window's dump is the count of its reading, under its feed's spec", async () => {
  const encoded = (await goldenSpecs(await loadGolden())).primary;
  const spec = encoded.spec;
  const firstPdtMs = 1796337834433;
  const first = firstSampled(firstPdtMs, 30, 3);
  const header = DumpHeader.parse({
    recipe: detectionRecipeHash(spec),
    source: { platform: "youtube", id: "ErHJBXTmm2Q" },
    startMs: 1796337840000,
    firstPdtMs,
    fps: 30,
    firstSampled: first,
    sampleEvery: 3,
    frames: sampledCount(15 * 150, first, 3),
    engine: { version: "0.3.0", ort: "1.31.1", ffmpeg: "9.0.2", modelSha256: spec.detector.sha256 },
    platform: "darwin-arm64",
    reading: { spec: encoded.hash, value: 2, evidenceRoot: "e".repeat(64) },
  });
  // Only the fields dumpIssues reads; checkReading is score.ts's separate check.
  const reading = {
    status: "ok",
    value: 2,
    source: header.source,
    window: { startMs: header.startMs, lengthMs: 60_000 },
    segments: Array.from({ length: 15 }, (_, i) => ({ sq: i, pdtMs: firstPdtMs + 5000 * i, durMs: 5000 })),
    evidenceRoot: "e".repeat(64),
    engine: header.engine,
  } as unknown as Reading;
  const issues = (h: Partial<DumpHeader>, r: Partial<Reading> = {}) =>
    dumpIssues({ ...header, ...h }, { ...reading, ...r } as Reading, encoded, "0.3.0");

  test("a consistent pair has none; each inconsistency is named", () => {
    expect(issues({})).toEqual([]);
    expect(issues({}, { status: "view_mismatch" } as Partial<Reading>)).toEqual([]); // counted all the same
    expect(issues({}, { status: "missing_segments" } as Partial<Reading>)).toEqual([
      "the reading is missing_segments: a feed failure has no footage to count",
    ]);
    const one = (h: Partial<DumpHeader>, r: Partial<Reading> = {}) => {
      const found = issues(h, r);
      expect(found).toHaveLength(1);
      return found[0];
    };
    expect(one({ reading: { ...header.reading, spec: "f".repeat(64) } })).toContain("made under spec");
    expect(one({ startMs: header.startMs + 1000 })).toContain("window starts");
    expect(one({ source: { platform: "youtube", id: "3MUS7A8OTXo" } })).toBe(
      "it is of youtube:3MUS7A8OTXo, the reading of youtube:ErHJBXTmm2Q",
    );
    // The reading's first segment one frame later: same durations, so only the first PDT differs.
    const later = reading.segments.map((s, i) => (i === 0 ? { ...s, pdtMs: s.pdtMs + 33 } : s));
    expect(one({}, { segments: later } as Partial<Reading>)).toBe(
      `its first PDT is ${firstPdtMs}, the reading's first segment's ${firstPdtMs + 33}`,
    );
    // Another frame rate shifts its first sampled frame and frame count as well; the fps is named among them.
    expect(issues({ fps: 25 })).toContain("its fps 25 is not the spec's");
    expect(one({ reading: { ...header.reading, evidenceRoot: "0".repeat(64) } })).toContain("evidence root");
    expect(one({ reading: { ...header.reading, value: 3 } })).toContain("count is 3");
    expect(one({ frames: header.frames - 1 })).toContain("sampled frames");
    expect(one({ firstSampled: (first + 1) % 3, frames: sampledCount(15 * 150, (first + 1) % 3, 3) })).toContain(
      "first PDT gives",
    );
    // An engine other than the scorer's: its version, and so the reading's too (both made by it).
    expect(issues({ engine: { ...header.engine, version: "0.2.0" } })).toEqual([
      "it was made by engine 0.2.0, not 0.3.0",
      "its engine is not the reading's",
    ]);
    expect(issues({ engine: { ...header.engine, ort: "1.30.0" } })[0]).toContain("spec's pins");
  });

  test("a reading over a 62-frame segment: its 2066 or 2067 ms durations are its frames", () => {
    // Two 2.066666 s segments, timed on the frame clock: 2066 ms, then 2067 (4133.333 ms in all, floored twice).
    const durs = [...Array<number>(13).fill(5000), 2066, 2067];
    const segments = durs.map((durMs, i) => ({
      sq: i,
      pdtMs: firstPdtMs + durs.slice(0, i).reduce((a, b) => a + b, 0),
      durMs,
    }));
    const frames = sampledCount(13 * 150 + 2 * 62, first, 3);
    expect(issues({ frames }, { segments } as Partial<Reading>)).toEqual([]);
    expect(issues({}, { segments } as Partial<Reading>)).toEqual([
      `it holds ${header.frames} sampled frames; the reading's segments ${frames}`,
    ]);
  });
});
