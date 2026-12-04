// The held-out scorer (src/replay.ts): a maximum matching of counted events to hand-counted crossings per direction,
// the tolerance derived from the spec, and the pre-declared pass rule.

import { describe, expect, test } from "bun:test";
import { decodeSpec } from "@parallax/core";
import { compareToTruth, matchMsOf, verdictOf, type ScoreError, type TruthEvent } from "../src/replay";
import { loadGolden, specFile } from "./fixtures";

const golden = await loadGolden();
const primary = decodeSpec(await Bun.file(specFile(golden.primary)).bytes()).spec;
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

  test("the same number of pairs as an exhaustive maximum matching, on random instances", () => {
    let seed = 12345;
    const rand = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed % n;
    };
    // Kuhn's augmenting paths: an independent maximum bipartite matching.
    const maximum = (es: number[], ts: number[], m: number) => {
      const owner = new Array<number>(ts.length).fill(-1);
      const augment = (e: number, seen: Set<number>): boolean => {
        for (let t = 0; t < ts.length; t++) {
          if (Math.abs(es[e]! - ts[t]!) > m || seen.has(t)) continue;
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
    for (let k = 0; k < 2000; k++) {
      const es = Array.from({ length: 1 + rand(6) }, () => rand(3000));
      const ts = Array.from({ length: 1 + rand(6) }, () => rand(3000));
      const errors = compareToTruth(
        es.map((tMs) => ({ tMs, dir: 1 as const })),
        ts.map((tMs) => ({ tMs, dir: 1 as const })),
        350,
      );
      const extras = errors.filter((e) => e.kind === "extra").length;
      expect(es.length - extras, JSON.stringify({ es, ts })).toBe(maximum(es, ts, 350));
    }
  });

  test("directions: same-direction pairs first; a leftover event against a leftover opposite crossing is a wrong direction", () => {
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
});
