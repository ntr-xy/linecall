// A capture's report.json as an index (src/capture-report.ts): EXTINF floats to frames and starts from the first pdt
// by the playlist's rule (hls.ts startAfter, the nearest ms), each recorded pdt checked against it.

import { expect, test } from "bun:test";
import { CaptureReportError, reportIndex } from "../src/capture-report";

const T = Date.parse("2026-12-06T20:22:04.924Z");
const at = (ms: number) => new Date(T + ms).toISOString();
const report = (...segments: [number, number, number?][]) =>
  segments.map(([pdtMs, durationS, sq], i) => ({ sq: sq ?? 100 + i, pdt: at(pdtMs), durationS }));
const index = (r: ReturnType<typeof report>) => reportIndex(r, 30).map((s) => [s.pdtMs - T, s.durMs]);

test("a 2.066666 s segment (62 frames) is timed as a playlist times it: 2067 ms, the next start rounded", () => {
  expect(index(report([0, 5], [5000, 2.066666], [7067, 5], [12067, 5]))).toEqual([
    [0, 5000],
    [5000, 2067],
    [7067, 5000],
    [12067, 5000],
  ]);
  // Last, it ends at its own rounded end; two of them make 4133.333 ms: 2067, then 2066.
  expect(index(report([0, 5], [5000, 2.066666]))).toEqual([
    [0, 5000],
    [5000, 2067],
  ]);
  expect(index(report([0, 2.066666], [2067, 2.066666], [4133, 5]))).toEqual([
    [0, 2067],
    [2067, 2066],
    [4133, 5000],
  ]);
});

test("a recorded pdt its anchor's frames do not give is refused; after an absent sq the next pdt anchors again", () => {
  expect(() => reportIndex(report([0, 5], [5000, 2.066666], [7066, 5]), 30)).toThrow(
    /sq 102: recorded at .*:11\.990Z, its anchor's frames put it at .*:11\.991Z/,
  );
  expect(() => reportIndex(report([0, 5], [5001, 5]), 30)).toThrow(CaptureReportError); // a 1 ms hole
  expect(index(report([0, 2.066666, 100], [20_000, 5, 102]))).toEqual([
    [0, 2067],
    [20_000, 5000],
  ]);
  // Whole-ms reports are timed as before: their recorded starts and EXTINF × 1000.
  expect(reportIndex(report([0, 5], [5000, 5], [10_000, 5]), 30)).toEqual([
    { sq: 100, pdtMs: T, durMs: 5000 },
    { sq: 101, pdtMs: T + 5000, durMs: 5000 },
    { sq: 102, pdtMs: T + 10_000, durMs: 5000 },
  ]);
});

test("an EXTINF that is not whole frames is refused", () => {
  expect(() => reportIndex(report([0, 5], [5000, 2.067]), 30)).toThrow(CaptureReportError);
  expect(() => reportIndex(report([0, 5.005]), 30)).toThrow(/sq 100: 5.005 s/);
});
