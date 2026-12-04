import { expect, test } from "bun:test";
import { decodeSpec } from "@parallax/core";
import { join } from "node:path";
import { extinfMs, parseMediaPlaylist, PlaylistError } from "../src/hls";
import { captureRange, planWindow, type SegmentInfo } from "../src/window";

const BASE = "https://example.invalid/hls_playlist/itag/232/playlist/index.m3u8";

const playlist = (...body: string[]) => ["#EXTM3U", "#EXT-X-VERSION:3", "#EXT-X-TARGETDURATION:5", ...body].join("\n");

test("segment start = last PDT anchor + exact EXTINF sum; sq from MEDIA-SEQUENCE, checked against /sq/N/", () => {
  const pl = parseMediaPlaylist(
    playlist(
      "#EXT-X-MEDIA-SEQUENCE:4612028",
      "#EXT-X-PROGRAM-DATE-TIME:2026-12-03T22:43:54.433+00:00",
      "#EXTINF:5.0,",
      "https://cdn.invalid/videoplayback/sq/4612028/goap/x",
      "#EXTINF:5.005,",
      "https://cdn.invalid/videoplayback/sq/4612029/goap/x",
      "#EXT-X-DISCONTINUITY",
      "#EXT-X-PROGRAM-DATE-TIME:2026-12-03T22:45:00.000Z",
      "#EXTINF:5.0,",
      "rel/sq/4612030/x",
    ),
    BASE,
  );
  expect(pl.ended).toBe(false);
  expect(pl.segments.map(({ sq, pdtMs, durMs }) => ({ sq, pdtMs, durMs }))).toEqual([
    { sq: 4612028, pdtMs: Date.parse("2026-12-03T22:43:54.433Z"), durMs: 5000 },
    { sq: 4612029, pdtMs: Date.parse("2026-12-03T22:43:59.433Z"), durMs: 5005 },
    { sq: 4612030, pdtMs: Date.parse("2026-12-03T22:45:00.000Z"), durMs: 5000 },
  ]);
  expect(pl.segments[2]!.uri).toBe("https://example.invalid/hls_playlist/itag/232/playlist/rel/sq/4612030/x");
});

test("a feed without PDT, or a discontinuity without a new anchor, is refused", () => {
  expect(() => parseMediaPlaylist(playlist("#EXT-X-MEDIA-SEQUENCE:1", "#EXTINF:5.0,", "a"), BASE)).toThrow(
    PlaylistError,
  );
  const unanchored = playlist(
    "#EXT-X-MEDIA-SEQUENCE:1",
    "#EXT-X-PROGRAM-DATE-TIME:2026-12-03T22:00:00Z",
    "#EXTINF:5.0,",
    "a",
    "#EXT-X-DISCONTINUITY",
    "#EXTINF:5.0,",
    "b",
  );
  expect(() => parseMediaPlaylist(unanchored, BASE)).toThrow(/no #EXT-X-PROGRAM-DATE-TIME/);
  // Tags apply to the next segment in any order: PDT before DISCONTINUITY is fine.
  const reordered = unanchored.replace(
    "#EXT-X-DISCONTINUITY",
    "#EXT-X-PROGRAM-DATE-TIME:2026-12-03T23:00:00Z\n#EXT-X-DISCONTINUITY",
  );
  expect(parseMediaPlaylist(reordered, BASE).segments[1]!.pdtMs).toBe(Date.parse("2026-12-03T23:00:00Z"));
});

test("sq in the URI must match the playlist position", () => {
  const pl = playlist(
    "#EXT-X-MEDIA-SEQUENCE:10",
    "#EXT-X-PROGRAM-DATE-TIME:2026-12-03T22:00:00Z",
    "#EXTINF:5.0,",
    "x/sq/11/y",
  );
  expect(() => parseMediaPlaylist(pl, BASE)).toThrow(/sq 11/);
});

test("EXTINF is exact milliseconds or refused", () => {
  expect(extinfMs("5")).toBe(5000);
  expect(extinfMs("5.0")).toBe(5000);
  expect(extinfMs("2.002000")).toBe(2002);
  expect(() => extinfMs("5.0004")).toThrow(/finer than 1 ms/);
  expect(() => extinfMs("0.000")).toThrow(/not positive/);
  expect(() => extinfMs("-5")).toThrow(PlaylistError);
});

const tokyo = decodeSpec(
  await Bun.file(
    join(import.meta.dir, "../../../specs/b779fb27da5a7549d95ae757676e9dfdab1560cc8adb028b2b0351cee5df7f76.json"),
  ).bytes(),
).spec;

/** 5 s segments from sq 100, the first starting at `t0`. */
const run = (t0: number, n: number, first = 100): SegmentInfo[] =>
  Array.from({ length: n }, (_, i) => ({ sq: first + i, pdtMs: t0 + 5000 * i, durMs: 5000 }));

test("time rule: every segment overlapping [start − preroll, end + postroll)", () => {
  const start = Date.parse("2026-12-03T22:44:00Z");
  const range = captureRange(tokyo, start);
  expect(range).toEqual({ startMs: start - 5000, endMs: start + 65000 });
  // Segment boundaries 433 ms before each whole second (the Tokyo feed): 15 segments, not the 14 starting inside.
  const index = run(start - 5567 - 20000, 40);
  const plan = planWindow(index, range);
  if (!plan.ok) throw new Error(plan.reason);
  expect(plan.segments.length).toBe(15);
  expect(plan.segments[0]!.pdtMs).toBe(start - 5567);
  expect(plan.segments.at(-1)!.pdtMs).toBe(start + 64433);
  // A segment ending exactly at the range start, or starting exactly at its end, does not overlap.
  const aligned = planWindow(run(start - 10000, 20), range);
  if (!aligned.ok) throw new Error(aligned.reason);
  expect(aligned.segments.map((s) => s.pdtMs)).toEqual(run(start - 5000, 14).map((s) => s.pdtMs));
});

test("footage the source does not have is missing_segments; a break in the feed's timeline is feed_down", () => {
  const start = Date.parse("2026-12-03T22:44:00Z");
  const range = captureRange(tokyo, start);
  const status = (index: SegmentInfo[]) => {
    const p = planWindow(index, range);
    return p.ok ? "ok" : p.status;
  };
  expect(status(run(start - 10000, 20))).toBe("ok");
  expect(status([])).toBe("missing_segments");
  expect(status(run(start - 4000, 20))).toBe("missing_segments"); // DVR head after the range start
  expect(status(run(start - 10000, 10))).toBe("missing_segments"); // ends before the range end
  const holed = run(start - 10000, 20).filter((s) => s.sq !== 105);
  expect(status(holed)).toBe("missing_segments");
  const restarted = run(start - 10000, 20).map((s) => (s.sq >= 105 ? { ...s, pdtMs: s.pdtMs + 30000 } : s));
  expect(status(restarted)).toBe("feed_down");
  expect(() => planWindow([...run(0, 2)].reverse(), range)).toThrow(/not ascending/);
});
