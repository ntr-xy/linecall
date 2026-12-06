import { expect, test } from "bun:test";
import { trackingRange } from "@parallax/core";
import { join } from "node:path";
import { frameTimeMs } from "../src/frame-clock";
import { extinfUs, parseMediaPlaylist, PlaylistError, segmentFrames } from "../src/hls";
import { framesIn } from "../src/segment";
import { selectWindow, type SegmentInfo } from "../src/window";
import { goldenSpecs, loadGolden } from "./fixtures";

const BASE = "https://example.invalid/hls_playlist/itag/232/playlist/index.m3u8";

const playlist = (...body: string[]) => ["#EXTM3U", "#EXT-X-VERSION:3", "#EXT-X-TARGETDURATION:5", ...body].join("\n");

test("segment start = last PDT anchor + the frame clock over the EXTINF frames; sq from MEDIA-SEQUENCE, checked against /sq/N/", () => {
  const pl = parseMediaPlaylist(
    playlist(
      "#EXT-X-MEDIA-SEQUENCE:4612028",
      "#EXT-X-PROGRAM-DATE-TIME:2026-12-03T22:43:54.433+00:00",
      "#EXTINF:5.0,",
      "https://cdn.invalid/videoplayback/sq/4612028/goap/x",
      "#EXTINF:5.066666,",
      "https://cdn.invalid/videoplayback/sq/4612029/goap/x",
      "#EXTINF:5.0,",
      "https://cdn.invalid/videoplayback/sq/4612030/goap/x",
      "#EXT-X-DISCONTINUITY",
      "#EXT-X-PROGRAM-DATE-TIME:2026-12-03T22:45:00.000Z",
      "#EXTINF:5.0,",
      "rel/sq/4612031/x",
    ),
    BASE,
    30,
  );
  const t = Date.parse("2026-12-03T22:43:54.433Z");
  expect(pl.ended).toBe(false);
  expect(pl.segments.map(({ uri: _, ...s }) => s)).toEqual([
    { sq: 4612028, pdtMs: t, durMs: 5000, exact: true },
    // 152 frames: 5066.667 ms, so the next start (302 frames in) is floored, 10066 ms after the anchor.
    { sq: 4612029, pdtMs: t + 5000, durMs: 5066, exact: true },
    { sq: 4612030, pdtMs: t + 10066, durMs: 5000, exact: false },
    { sq: 4612031, pdtMs: Date.parse("2026-12-03T22:45:00.000Z"), durMs: 5000, exact: true },
  ]);
  expect(pl.segments[3]!.uri).toBe("https://example.invalid/hls_playlist/itag/232/playlist/rel/sq/4612031/x");
});

test("segments without a PDT anchor are listed but untimed", () => {
  const none = parseMediaPlaylist(playlist("#EXT-X-MEDIA-SEQUENCE:1", "#EXTINF:5.0,", "a"), BASE, 30);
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
  const pl = parseMediaPlaylist(unanchored, BASE, 30);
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
  expect(parseMediaPlaylist(reordered, BASE, 30).segments[1]!.pdtMs).toBe(Date.parse("2026-12-03T22:30:00Z"));
  expect(() => parseMediaPlaylist("<html>", BASE, 30)).toThrow(PlaylistError);
  expect(() => parseMediaPlaylist("", BASE, 30)).toThrow(PlaylistError);
});

test("sq in the URI must match the playlist position", () => {
  const pl = playlist(
    "#EXT-X-MEDIA-SEQUENCE:10",
    "#EXT-X-PROGRAM-DATE-TIME:2026-12-03T22:00:00Z",
    "#EXTINF:5.0,",
    "x/sq/11/y",
  );
  expect(() => parseMediaPlaylist(pl, BASE, 30)).toThrow(/sq 11/);
});

test("EXTINF: integer µs within 1 µs of a whole number of frames, or refused", () => {
  const frames = (s: string) => segmentFrames(extinfUs(s), 30);
  // YouTube's odd segments (4, 62, 152, 154 frames) and its ordinary ones.
  expect(["0.133333", "2.066666", "5.066666", "5.133333", "5.0", "5", "2.000000"].map(frames)).toEqual([
    4, 62, 152, 154, 150, 150, 60,
  ]);
  expect(extinfUs("2.066666")).toBe(2_066_666);
  // 2.067 s is 62.01 frames; 7 decimals are more than µs; 5.005 s is not whole frames at 30 fps.
  for (const s of ["2.067", "2.0666666", "5.005", "0.000", "0.016666", "-5", "5.", "abc"])
    expect(() => frames(s), s).toThrow(PlaylistError);
  // At another rung's fps the same rule: 2.002 s is 50.05 frames at 25 fps, 2.0 s is 50.
  expect(segmentFrames(extinfUs("2.0"), 25)).toBe(50);
  expect(() => segmentFrames(extinfUs("2.002"), 25)).toThrow(PlaylistError);
});

test("a refused EXTINF untimes its segment and the rest up to the next anchor; the playlist still parses", () => {
  const pl = parseMediaPlaylist(
    playlist(
      "#EXT-X-MEDIA-SEQUENCE:1",
      "#EXT-X-PROGRAM-DATE-TIME:2026-12-03T22:00:00Z",
      "#EXTINF:5.0,",
      "a",
      "#EXTINF:2.067,",
      "b",
      "#EXTINF:5.0,",
      "c",
      "#EXT-X-PROGRAM-DATE-TIME:2026-12-03T23:00:00Z",
      "#EXTINF:5.0,",
      "d",
    ),
    BASE,
    30,
  );
  expect(pl.segments.map((s) => [s.pdtMs, s.durMs])).toEqual([
    [Date.parse("2026-12-03T22:00:00Z"), 5000],
    [null, null],
    [null, null],
    [Date.parse("2026-12-03T23:00:00Z"), 5000],
  ]);
});

// Two real playlists of one rung of the Tokyo feed, fetched 2026-12-06 (test/fixtures, URIs replaced by seg/<sq>.ts,
// trimmed after sq 4662520): android_vr's itag 95 (4 h DVR, head sq 4660320) holds one odd segment, sq 4662165 at
// 5.066666 s (152 frames); the default client's itag 232 (1 h DVR) starts after it, at sq 4662479.
const FIXTURES = join(import.meta.dir, "fixtures");
const ODD = 4662165;
const vr = parseMediaPlaylist(await Bun.file(join(FIXTURES, "youtube-odd-itag95.m3u8")).text(), BASE, 30);
const web = parseMediaPlaylist(await Bun.file(join(FIXTURES, "youtube-odd-itag232.m3u8")).text(), BASE, 30);
const VR0 = Date.parse("2026-12-06T17:48:24.924Z");
const bySq = (p: typeof vr, sq: number) => p.segments.find((s) => s.sq === sq)!;

test("the real playlists parse, the odd segment timed; after it, android_vr's starts are floored", () => {
  expect([vr.firstSq, vr.lastSq, web.firstSq, web.lastSq]).toEqual([4660320, 4662520, 4662479, 4662520]);
  expect(vr.segments.every((s) => s.pdtMs !== null) && web.segments.every((s) => s.pdtMs !== null)).toBe(true);
  const { uri: _, ...odd } = bySq(vr, ODD);
  expect(odd).toEqual({ sq: ODD, pdtMs: VR0 + 5000 * (ODD - 4660320), durMs: 5066, exact: true });
  expect(vr.segments.filter((s) => s.sq > ODD && s.pdtMs !== null && s.exact)).toEqual([]);
  // Default's head: android_vr's anchor plus 323852 frames is …19.990667; default prints …19.991 (its rounding), and
  // android_vr's floored start is …19.990, which is why only exact starts are trusted.
  expect(bySq(web, 4662479)).toMatchObject({ pdtMs: Date.parse("2026-12-06T20:48:19.991Z"), exact: true });
  expect(bySq(vr, 4662479)).toMatchObject({ pdtMs: Date.parse("2026-12-06T20:48:19.990Z"), exact: false });
  expect(web.segments.every((s) => s.pdtMs !== null && s.exact && s.durMs === 5000)).toBe(true);
});

test("within a window, each segment's start is the frame clock's time of its first frame", () => {
  // A window over the odd segment, its first segment exact: frame k of the footage at frameTimeMs is where each
  // segment's PDT puts it.
  const startMs = VR0 + 5000 * (ODD - 4660320) - 20_000;
  const sel = selectWindow(
    vr.segments.flatMap((s) => (s.pdtMs === null ? [] : [{ sq: s.sq, pdtMs: s.pdtMs, durMs: s.durMs }])),
    { beginMs: startMs - 5000, endMs: startMs + 65_000 },
  );
  if (!sel.ok) throw new Error(sel.reason);
  const clock = { offsetMs: sel.segments[0]!.pdtMs - startMs, fps: 30 };
  let cumFrames = 0;
  for (const s of sel.segments) {
    expect(frameTimeMs(clock, cumFrames), `sq ${s.sq}`).toBe(s.pdtMs - startMs);
    cumFrames += framesIn(s.durMs, 30);
  }
  expect(sel.segments.map((s) => s.durMs)).toContain(5066);
  expect(frameTimeMs(clock, cumFrames)).toBe(sel.segments.at(-1)!.pdtMs + sel.segments.at(-1)!.durMs - startMs);
});

const tokyo = (await goldenSpecs(await loadGolden())).models.get("640x640")!.spec;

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
