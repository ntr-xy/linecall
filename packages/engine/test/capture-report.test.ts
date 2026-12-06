// A capture's report.json as an index (src/capture-report.ts): EXTINF floats to frames by the playlist rule, the
// next segment's start as a segment's end when it is one, and the frame clock's floored end otherwise.

import { expect, test } from "bun:test";
import { CaptureReportError, reportIndex } from "../src/capture-report";

const T = Date.parse("2026-12-06T20:22:04.924Z");
const at = (ms: number) => new Date(T + ms).toISOString();
const report = (...segments: [number, number][]) =>
  segments.map(([pdtMs, durationS], i) => ({ sq: 100 + i, pdt: at(pdtMs), durationS }));
const durations = (r: ReturnType<typeof report>) => reportIndex(r, 30).map((s) => s.durMs);

test("a 2.066666 s segment (62 frames) lasts to the next start, 2066 or 2067 ms as printed", () => {
  // Printed as the rounded frame-accurate time (…7066.667 → 7067), or floored.
  expect(durations(report([0, 5], [5000, 2.066666], [7067, 5], [12067, 5]))).toEqual([5000, 2067, 5000, 5000]);
  expect(durations(report([0, 5], [5000, 2.066666], [7066, 5], [12066, 5]))).toEqual([5000, 2066, 5000, 5000]);
  expect(reportIndex(report([0, 5], [5000, 2.066666], [7067, 5]), 30).map((s) => s.pdtMs)).toEqual([
    T,
    T + 5000,
    T + 7067,
  ]);
  // Last, it ends at its own start plus its frames, floored.
  expect(durations(report([0, 5], [5000, 2.066666]))).toEqual([5000, 2066]);
});

test("a next start that is not the segment's end leaves a hole; whole-ms reports are as before", () => {
  expect(durations(report([0, 5], [5001, 5], [10_001, 5]))).toEqual([5000, 5000, 5000]); // a 1 ms hole after sq 100
  expect(durations(report([0, 2.066666], [5000, 5]))).toEqual([2066, 5000]);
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
