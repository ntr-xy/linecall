import { expect, test } from "bun:test";
import { decodeSpec, trackingRange } from "@parallax/core";
import { join } from "node:path";
import { extinfMs, parseMediaPlaylist, PlaylistError } from "../src/hls";
import { selectWindow, type SegmentInfo } from "../src/window";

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

test("segments without a PDT anchor are listed but untimed", () => {
  const none = parseMediaPlaylist(playlist("#EXT-X-MEDIA-SEQUENCE:1", "#EXTINF:5.0,", "a"), BASE);
  expect(none.segments.map((s) => s.pdtMs)).toEqual([null]);
  expect([none.firstSq, none.lastSq]).toEqual([1, 1]);
  const unanchored = playlist(
    "#EXT-X-MEDIA-SEQUENCE:1",
    "#EXT-X-PROGRAM-DATE-TIME:2026-12-03T22:00:00Z",
    "#EXTINF:5.0,",
    "a",
    "#EXT-X-DISCONTINUITY",
    "#EXTINF:5.0,",
    "b",
    "#EXTINF:5.0,",
    "c",
    "#EXT-X-PROGRAM-DATE-TIME:2026-12-03T23:00:00Z",
    "#EXTINF:5.0,",
    "d",
  );
  const pl = parseMediaPlaylist(unanchored, BASE);
  // After a discontinuity without a new anchor the old one says nothing; the next PDT times the rest again.
  expect(pl.segments.map((s) => s.pdtMs)).toEqual([
    Date.parse("2026-12-03T22:00:00Z"),
    null,
    null,
    Date.parse("2026-12-03T23:00:00Z"),
  ]);
  expect([pl.firstSq, pl.lastSq]).toEqual([1, 4]);
  // Tags apply to the next segment in any order: PDT before DISCONTINUITY is fine.
  const reordered = unanchored.replace(
    "#EXT-X-DISCONTINUITY",
    "#EXT-X-PROGRAM-DATE-TIME:2026-12-03T22:30:00Z\n#EXT-X-DISCONTINUITY",
  );
  expect(parseMediaPlaylist(reordered, BASE).segments[1]!.pdtMs).toBe(Date.parse("2026-12-03T22:30:00Z"));
  expect(() => parseMediaPlaylist("<html>", BASE)).toThrow(PlaylistError);
  expect(() => parseMediaPlaylist("", BASE)).toThrow(PlaylistError);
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
    join(import.meta.dir, "../../../specs/59087726df9770ef2ddc324782b28edc11d90da0502eee3d7a0df561800956d9.json"),
  ).bytes(),
).spec;

/** 5 s segments from sq 100, the first starting at `t0`. */
const run = (t0: number, n: number, first = 100): SegmentInfo[] =>
  Array.from({ length: n }, (_, i) => ({ sq: first + i, pdtMs: t0 + 5000 * i, durMs: 5000 }));

test("time rule: every segment overlapping [start − preroll, end + postroll)", () => {
  const start = Date.parse("2026-12-03T22:44:00Z");
  const range = trackingRange(tokyo, start);
  expect(range).toEqual({ beginMs: start - 5000, endMs: start + 65000 });
  // Segment boundaries 433 ms before each whole second (the Tokyo feed): 15 segments, not the 14 starting inside.
  const sel = selectWindow(run(start - 5567 - 20000, 40), range);
  if (!sel.ok) throw new Error(sel.reason);
  expect(sel.segments.length).toBe(15);
  expect(sel.segments[0]!.pdtMs).toBe(start - 5567);
  expect(sel.segments.at(-1)!.pdtMs).toBe(start + 64433);
  // A segment ending exactly at the range start, or starting exactly at its end, does not overlap.
  const aligned = selectWindow(run(start - 10000, 20), range);
  if (!aligned.ok) throw new Error(aligned.reason);
  expect(aligned.segments.map((s) => s.pdtMs)).toEqual(run(start - 5000, 14).map((s) => s.pdtMs));
});

test("an index that cannot provide the range says which way it falls short", () => {
  const start = Date.parse("2026-12-03T22:44:00Z");
  const range = trackingRange(tokyo, start);
  const shortfall = (index: SegmentInfo[]) => {
    const sel = selectWindow(index, range);
    return sel.ok ? "ok" : sel.shortfall;
  };
  expect(shortfall(run(start - 10000, 20))).toBe("ok");
  expect(shortfall([])).toBe("endsEarly");
  expect(shortfall(run(start - 4000, 20))).toBe("startsLate"); // a DVR head after the range start
  expect(shortfall(run(start + 70000, 5))).toBe("startsLate"); // everything after the range
  expect(shortfall(run(start - 10000, 10))).toBe("endsEarly"); // the live edge before the range end
  // Coverage of the end is exact: a run ending 1 ms short of the range end does not cover it.
  expect(shortfall(run(start - 10000, 15))).toBe("ok"); // the last segment ends exactly at the range end
  const shortEnd = run(start - 10000, 15).map((s, i) => (i === 14 ? { ...s, durMs: 4999 } : s));
  expect(shortfall(shortEnd)).toBe("endsEarly");
  // Breaks: an sq gap inside, a hole in the timeline inside, and a hole just before the range start.
  expect(shortfall(run(start - 10000, 20).filter((s) => s.sq !== 105))).toBe("broken");
  expect(shortfall(run(start - 10000, 20).map((s) => (s.sq >= 105 ? { ...s, pdtMs: s.pdtMs + 3000 } : s)))).toBe(
    "broken",
  );
  const restartedJustBefore = run(start - 20000, 20).map((s) => (s.sq >= 103 ? { ...s, pdtMs: s.pdtMs + 2000 } : s));
  expect(shortfall(restartedJustBefore)).toBe("broken");
  expect(() => selectWindow([...run(0, 2)].reverse(), range)).toThrow(/not ascending/);
});
