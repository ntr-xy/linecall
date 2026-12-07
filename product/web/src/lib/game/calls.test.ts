import { describe, expect, test } from "bun:test";
import { callRecord, scoreCall, type Call } from "./calls";

const final = (value: number) => ({ kind: "final" as const, value: String(value), evidenceRoot: "00".repeat(32) });

describe("scoring a call", () => {
  test("over wins above the line; under wins at or below it, like a market's YES and NO", () => {
    expect(scoreCall({ side: "over", line: 12 }, final(13))).toEqual({ kind: "won", value: 13 });
    expect(scoreCall({ side: "over", line: 12 }, final(12))).toEqual({ kind: "lost", value: 12 });
    expect(scoreCall({ side: "under", line: 12 }, final(12))).toEqual({ kind: "won", value: 12 });
    expect(scoreCall({ side: "under", line: 12 }, final(13))).toEqual({ kind: "lost", value: 13 });
  });
  test("a failed round voids the call; a pending one has no result yet", () => {
    expect(scoreCall({ side: "over", line: 12 }, { kind: "failed", reason: "noQuorum" })).toEqual({ kind: "void" });
    expect(scoreCall({ side: "over", line: 12 }, { kind: "pending" })).toBeNull();
  });
});

describe("the record", () => {
  const c = (windowStart: number, result?: Call["result"]): { call: Call } => ({
    call: { side: "over", line: 10, windowStart, ...(result && { result }) },
  });
  const won = { kind: "won" as const, value: 11 };
  const lost = { kind: "lost" as const, value: 9 };

  test("the streak counts wins back from the latest decided call; voids and pending calls are skipped", () => {
    const r = callRecord({
      a: c(100, won),
      b: c(200, lost),
      d: c(300, won),
      e: c(400, { kind: "void" }),
      f: c(500, won),
      g: c(600),
    });
    expect([r.streak, r.best, r.won, r.lost]).toEqual([2, 2, 3, 1]);
    expect(r.calls.map((x) => x.round)).toEqual(["g", "f", "e", "d", "b", "a"]);
  });
  test("best is the longest run of wins; rounds without a call are not calls", () => {
    const r = callRecord({ a: c(1, won), b: c(2, won), d: c(3, won), e: c(4, lost), f: {}, g: c(5, won) });
    expect([r.streak, r.best, r.calls.length]).toEqual([1, 3, 5]);
  });
});
