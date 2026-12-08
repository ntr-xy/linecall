import { expect, test } from "bun:test";
import { trackingRange } from "@parallax/core";
import { join } from "node:path";
import { frameTimeMs } from "../src/frame-clock";
import { extinfUs, parseMediaPlaylist, PlaylistError, segmentFrames, startAfter } from "../src/hls";
import { framesIn } from "../src/segment";
import { selectWindow, type SegmentInfo } from "../src/window";
import { goldenSpecs, loadGolden } from "./fixtures";

const BASE = "https://example.invalid/hls_playlist/itag/232/playlist/index.m3u8";

const playlist = (...body: string[]) => ["#EXTM3U", "#EXT-X-VERSION:3", "#EXT-X-TARGETDURATION:5", ...body].join("\n");

test("segment start = last PDT anchor + its EXTINF frames, to the nearest ms; sq from MEDIA-SEQUENCE, checked against /sq/N/", () => {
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
    { sq: 4612028, frames: 150, pdtMs: t, durMs: 5000, anchorSq: 4612028, anchorDiscontinuity: false },
    // 152 frames: 5066.667 ms, so the next start (302 frames in) is 10066.667 ms after the anchor, rounded to 10067.
    { sq: 4612029, frames: 152, pdtMs: t + 5000, durMs: 5067, anchorSq: 4612028, anchorDiscontinuity: false },
    { sq: 4612030, frames: 150, pdtMs: t + 10067, durMs: 5000, anchorSq: 4612028, anchorDiscontinuity: false },
    // A DISCONTINUITY with its own PDT on one segment: the playlist says a new timeline starts there.
    {
      sq: 4612031,
      frames: 150,
      pdtMs: Date.parse("2026-12-03T22:45:00.000Z"),
      durMs: 5000,
      anchorSq: 4612031,
      anchorDiscontinuity: true,
    },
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
  // A PDT segments after a bare DISCONTINUITY is not marked: the tags must sit on the one segment.
  expect(pl.segments[3]).toMatchObject({ anchorSq: 4, anchorDiscontinuity: false });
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
  // The tolerance's edge: 5.000001 s is 30 µs·fps off 150 frames (accepted), 5.000002 is 60 (refused).
  expect(frames("5.000001")).toBe(150);
  expect(() => frames("5.000002")).toThrow(PlaylistError);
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

test("startAfter: the nearest ms, halves up, in exact integer arithmetic", () => {
  // At 30 fps a frame is a third of a ms off whole: 1 → 33.333 (33), 2 → 66.667 (67).
  expect([0, 1, 2, 3, 152, 302].map((cf) => startAfter(1000, cf, 30))).toEqual([1000, 1033, 1067, 1100, 6067, 11067]);
  // At 48 fps frame 3 is 62.5 ms in: up to 63; frame 9 is 187.5: 188. 60 fps has no halves (thirds again).
  expect([1, 3, 6, 9].map((cf) => startAfter(0, cf, 48))).toEqual([21, 63, 125, 188]);
  expect(startAfter(1_796_590_099_000, 3, 48)).toBe(1_796_590_099_063);
  // Beyond 2^53 / 1000 frames the products would not be exact as doubles; BigInt keeps them exact.
  expect(startAfter(1_796_590_099_991, 2 ** 40 + 1, 30)).toBe(
    1_796_590_099_991 + Math.round(((2 ** 40 + 1) * 1000) / 30),
  );
});

// Two real playlists of one rung of the Tokyo feed, fetched 2026-12-06 (test/fixtures, URIs replaced by seg/<sq>.ts):
// android_vr's itag 95 (2880 segments, head sq 4660320) holds one odd segment, sq 4662165 at 5.066666 s (152 frames);
// the default client's itag 232 (720 segments) starts after it, at sq 4662479.
const FIXTURES = join(import.meta.dir, "fixtures");
const ODD = 4662165;
const vr = parseMediaPlaylist(await Bun.file(join(FIXTURES, "youtube-odd-itag95.m3u8")).text(), BASE, 30);
const web = parseMediaPlaylist(await Bun.file(join(FIXTURES, "youtube-odd-itag232.m3u8")).text(), BASE, 30);
const VR0 = Date.parse("2026-12-06T17:48:24.924Z");
const times = (p: typeof vr) => new Map(p.segments.map((s) => [s.sq, { pdtMs: s.pdtMs, durMs: s.durMs }]));

test("the real playlists parse, the odd segment timed, and both clients give every common sq the same time", () => {
  // The two anchors are on either side of the odd segment; they agree here because android_vr's anchor is at a whole
  // ms of frame time, which no client can know in general (time-guard.ts).
  expect([vr.firstSq, vr.lastSq, web.firstSq, web.lastSq]).toEqual([4660320, 4663199, 4662479, 4663198]);
  expect(vr.segments.every((s) => s.pdtMs !== null) && web.segments.every((s) => s.pdtMs !== null)).toBe(true);
  expect(times(vr).get(ODD)).toEqual({ pdtMs: VR0 + 5000 * (ODD - 4660320), durMs: 5067 });
  // Default's head: android_vr's anchor plus 323852 frames is …19.990667, rounded …19.991, which default prints.
  expect(times(vr).get(4662479)!.pdtMs).toBe(Date.parse("2026-12-06T20:48:19.991Z"));
  const [a, b] = [times(vr), times(web)];
  expect(b.size).toBe(720);
  for (const [sq, t] of b) expect(a.get(sq), `sq ${sq}`).toEqual(t);
});

test("constructed: anchors on either side of one odd segment agree when the first is at a whole ms of frame time", () => {
  // Client A anchored before the odd segment at an exact frame time, client B at its next segment with YouTube's
  // print (the rounded frame-accurate time); 2.066666 (+2/3 ms), 0.133333 (+1/3) and 5.133333 (+1/3) in turn. At
  // another phase of A's anchor they may differ by 1 ms (time-guard.test.ts).
  for (const odd of ["2.066666", "0.133333", "5.133333"]) {
    const t0 = Date.parse("2026-12-06T12:00:00.437Z");
    const frames = segmentFrames(extinfUs(odd), 30);
    const exactNext = t0 + 10_000 + (frames * 1000) / 30;
    const a = parseMediaPlaylist(
      playlist(
        "#EXT-X-MEDIA-SEQUENCE:10",
        `#EXT-X-PROGRAM-DATE-TIME:${new Date(t0).toISOString()}`,
        ...["5.0", "5.0", odd, "5.0", "5.0", "5.0"].flatMap((d, i) => [`#EXTINF:${d},`, `seg/${10 + i}.ts`]),
      ),
      BASE,
      30,
    );
    const b = parseMediaPlaylist(
      playlist(
        "#EXT-X-MEDIA-SEQUENCE:13",
        `#EXT-X-PROGRAM-DATE-TIME:${new Date(Math.round(exactNext)).toISOString()}`,
        ...[13, 14, 15].flatMap((sq) => ["#EXTINF:5.0,", `seg/${sq}.ts`]),
      ),
      BASE,
      30,
    );
    for (const [sq, t] of times(b)) expect(times(a).get(sq), `${odd} sq ${sq}`).toEqual(t);
  }
});

test("an anchor between two odd segments that do not cancel times later segments 1 ms off an anchor before both", () => {
  // (The time guard, time-guard.ts, keeps two such snapshots from both timing a window.)
  // Frame-accurate starts from t0 (whole ms): sq 12 at 10066.667 (after odd1, 152 frames), sq 14 at 20133.333 (after
  // odd2). A is anchored at t0; B at sq 12, printed 10067 (YouTube's rounding), which B takes as exact. At sq 14 A
  // rounds 20133.333 to 20133; B computes 10067 + 10066.667 = 20133.667, so 20134.
  const t0 = Date.parse("2026-12-06T12:00:00.000Z");
  const durs = ["5.0", "5.066666", "5.0", "5.066666", "5.0", "5.0"];
  const a = parseMediaPlaylist(
    playlist(
      "#EXT-X-MEDIA-SEQUENCE:10",
      `#EXT-X-PROGRAM-DATE-TIME:${new Date(t0).toISOString()}`,
      ...durs.flatMap((d, i) => [`#EXTINF:${d},`, `seg/${10 + i}.ts`]),
    ),
    BASE,
    30,
  );
  const b = parseMediaPlaylist(
    playlist(
      "#EXT-X-MEDIA-SEQUENCE:12",
      `#EXT-X-PROGRAM-DATE-TIME:${new Date(t0 + 10_067).toISOString()}`,
      ...durs.slice(2).flatMap((d, i) => [`#EXTINF:${d},`, `seg/${12 + i}.ts`]),
    ),
    BASE,
    30,
  );
  const [ta, tb] = [times(a), times(b)];
  // They agree on sq 12 and on odd2's start; odd2 then ends at 20133 for A and 20134 for B.
  expect(tb.get(12)).toEqual(ta.get(12));
  expect([ta.get(13), tb.get(13)]).toEqual([
    { pdtMs: t0 + 15_067, durMs: 5066 },
    { pdtMs: t0 + 15_067, durMs: 5067 },
  ]);
  expect([ta.get(14)!.pdtMs, tb.get(14)!.pdtMs]).toEqual([t0 + 20_133, t0 + 20_134]); // 20133.333: 1 ms apart
});

test("within a window, frame times run on the floor clock from its first segment; later starts are within 1 ms of it", () => {
  // The engine times frames by frameTimeMs from the first segment's PDT only (engine.ts, replay.ts, slitscan.ts);
  // later starts are rounded from the anchor, so a segment boundary may sit 1 ms after its first frame's time.
  const startMs = VR0 + 5000 * (ODD - 4660320) - 20_000;
  const sel = selectWindow(
    vr.segments.flatMap((s) => (s.pdtMs === null ? [] : [{ sq: s.sq, pdtMs: s.pdtMs, durMs: s.durMs }])),
    { beginMs: startMs - 5000, endMs: startMs + 65_000 },
  );
  if (!sel.ok) throw new Error(sel.reason);
  const clock = { offsetMs: sel.segments[0]!.pdtMs - startMs, fps: 30 };
  let cumFrames = 0;
  const off: number[] = [];
  for (const s of sel.segments) {
    off.push(s.pdtMs - startMs - frameTimeMs(clock, cumFrames));
    cumFrames += framesIn(s.durMs, 30);
  }
  expect(sel.segments.map((s) => s.durMs)).toContain(5067);
  // Before and at the odd segment, equal; after it, the rounded start is 1 ms past the floored frame time.
  expect(off).toEqual(sel.segments.map((s) => (s.sq > ODD ? 1 : 0)));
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
