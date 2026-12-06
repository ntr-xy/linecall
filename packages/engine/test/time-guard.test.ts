// The time guard (src/time-guard.ts): when a playlist snapshot may time a window. Listings of 5 s segments at 30 fps
// (150 frames each), sq `head` up, the live edge the end of the last; windows of 14 segments.

import { expect, test } from "bun:test";
import { parseMediaPlaylist, type MediaPlaylist } from "../src/hls";
import { guardIssue } from "../src/time-guard";

const T = Date.parse("2026-12-06T12:00:00.000Z");

/** A listing of `n` segments from sq `head`, anchored at `anchorMs`; `durs` and `tags` (before a segment) by sq. */
function listing(
  head: number,
  n: number,
  {
    anchorMs = T,
    durs = {},
    tags = {},
  }: { anchorMs?: number; durs?: Record<number, string>; tags?: Record<number, string[]> } = {},
): MediaPlaylist {
  const lines = [
    "#EXTM3U",
    `#EXT-X-MEDIA-SEQUENCE:${head}`,
    `#EXT-X-PROGRAM-DATE-TIME:${new Date(anchorMs).toISOString()}`,
  ];
  for (let sq = head; sq < head + n; sq++)
    lines.push(...(tags[sq] ?? []), `#EXTINF:${durs[sq] ?? "5.0"},`, `seg/${sq}.ts`);
  return parseMediaPlaylist(lines.join("\n"), "https://x.invalid/", 30);
}
/** The guard for the window of 14 segments ending `lag` segments before the live edge. */
const guard = (p: MediaPlaylist, lag = 60) => guardIssue(p, p.lastSq! - lag - 13, p.lastSq! - lag, 30);

test("a window ending up to 10 min before the live edge, anchored at least 50 min before it, may be timed", () => {
  expect(guard(listing(1000, 720))).toBeNull();
  expect(guard(listing(1000, 720), 120)).toBeNull(); // 10.0 min
  expect(guard(listing(1000, 720), 121)).toMatch(/the window ends 10\.1 min before the live edge, more than 10 min/);
  expect(guard(listing(1000, 600))).toBeNull(); // 50.0 min
  expect(guard(listing(1000, 599))).toMatch(
    /its anchor \(sq 1000\) is 49\.9 min before the live edge, less than 50 min/,
  );
  // No exception for a playlist that starts at sq 0: depth is required whatever the head.
  expect(guard(listing(0, 100))).toMatch(/less than 50 min/);
});

test("an odd segment between the anchor and the window must have started under 35 min before the live edge", () => {
  // sq 1300 (152 frames) then sq 1301 (148): 152 + 148 + 418 × 150 frames = 35.0 min from sq 1300 to the edge.
  const at35 = listing(1000, 720, { durs: { 1300: "5.066666", 1301: "4.933333" } });
  expect(guard(at35)).toMatch(
    /odd segment sq 1300 \(152 frames\) before the window started 35\.0 min before the live edge, not under 35 min/,
  );
  expect(guard(listing(1000, 720, { durs: { 1302: "5.066666" } }))).toBeNull(); // 34.9 min
  expect(guard(listing(1000, 720, { durs: { 1180: "5.066666" } }))).toMatch(/odd segment sq 1180 .* 45\.0 min/);
  // The anchor's own segment counts: odd and 60 min old (an anchor at least 50 min deep is always over 35 min old).
  expect(guard(listing(1000, 720, { durs: { 1000: "5.066666" } }))).toMatch(
    /odd segment sq 1000 \(152 frames\) .* 60\.0 min/,
  );
  // In the window, or after it, an odd segment needs nothing; nor does a whole-ms one of another length.
  expect(guard(listing(1000, 720, { durs: { 1650: "5.066666", 1700: "0.133333" } }))).toBeNull();
  expect(guard(listing(1000, 720, { durs: { 1180: "2.0" } }))).toBeNull();
});

test("the window must be one timed run from its anchor, and the live edge measured", () => {
  // A PDT inside the window (continuing the same time): two anchors over it.
  const reanchored = listing(1000, 720, {
    tags: { 1650: [`#EXT-X-PROGRAM-DATE-TIME:${new Date(T + 650 * 5000).toISOString()}`] },
  });
  expect(guard(reanchored)).toMatch(/not one timed run from its anchor \(sq 1000\): sq 1650 is anchored at sq 1650/);
  // A refused EXTINF after the window: the footage after it is not measured.
  expect(guard(listing(1000, 720, { durs: { 1700: "2.067" } }))).toMatch(/sq 1700's length is unknown/);
});

test("anchors on either side of an odd segment, at an unknown phase, disagree: the guard lets only one time the window", () => {
  // Frame time is X + 2/3 ms at sq 1000 (an earlier odd segment's phase), printed X + 1 as A's anchor. sq 1480 is odd
  // (152 frames, 20 min before the edge); B is anchored at sq 1481, at X + 2/3 + 480 × 5000 + 5066.667, printed
  // X + 2405067. From sq 1481 on, A's starts are 1 ms after B's (and B's are YouTube's).
  const X = T;
  const a = listing(1000, 720, { anchorMs: X + 1, durs: { 1480: "5.066666" } });
  const b = listing(1481, 239, { anchorMs: X + 2_405_067 });
  const start = (p: MediaPlaylist, sq: number) => p.segments[sq - p.firstSq!]!.pdtMs!;
  expect(start(a, 1646) - start(b, 1646)).toBe(1);
  expect(guard(a)).toBeNull();
  expect(guard(b)).toMatch(/its anchor \(sq 1481\) is 19\.9 min before the live edge, less than 50 min/);
  // B could only pass with its anchor 50 min deep, before the odd segment, where it would agree with A.
});
