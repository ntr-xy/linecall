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

/** A DISCONTINUITY with its own PDT on one segment: where a reconnected ingest starts a new timeline. */
const reconnect = (anchorMs: number) => [
  "#EXT-X-DISCONTINUITY",
  `#EXT-X-PROGRAM-DATE-TIME:${new Date(anchorMs).toISOString()}`,
];

test("a marked anchor (DISCONTINUITY and PDT on one segment) needs no depth; an unmarked one does", () => {
  // The anchor at sq 1580 is 140 segments (11.7 min) before the edge; the window is sq 1646-1659.
  const at = T + 3_600_000;
  expect(guard(listing(1000, 720, { tags: { 1580: reconnect(at) } }))).toBeNull();
  // The same PDT without the DISCONTINUITY, or with it a segment earlier: an ordinary anchor, held to the depth rule.
  expect(
    guard(listing(1000, 720, { tags: { 1580: [`#EXT-X-PROGRAM-DATE-TIME:${new Date(at).toISOString()}`] } })),
  ).toMatch(/its anchor \(sq 1580\) is 11\.7 min before the live edge, less than 50 min/);
  expect(
    guard(
      listing(1000, 720, {
        tags: { 1579: ["#EXT-X-DISCONTINUITY"], 1580: [`#EXT-X-PROGRAM-DATE-TIME:${new Date(at).toISOString()}`] },
      }),
    ),
  ).toMatch(/less than 50 min/);
  // A window straddling the marked anchor is never one timed run.
  expect(guard(listing(1000, 720, { tags: { 1650: reconnect(at) } }))).toMatch(
    /not one timed run from its anchor \(sq 1000\): sq 1650 is anchored at sq 1650/,
  );
});

test("a marked head is an ordinary head: the depth rule binds it, as tags on a listing's head prove nothing", () => {
  // A 25 min listing whose head carries DISCONTINUITY and PDT, as a server could print it.
  const short = listing(1000, 300, { tags: { 1000: ["#EXT-X-DISCONTINUITY"] } });
  expect(short.segments[0]).toMatchObject({ anchorSq: 1000, anchorDiscontinuity: true });
  expect(guard(short)).toMatch(/its anchor \(sq 1000\) is 25\.0 min before the live edge, less than 50 min/);
});

test("a PDT after a marked anchor, with no DISCONTINUITY of its own, is an ordinary anchor again", () => {
  const at = T + 3_600_000;
  const p = listing(1000, 720, {
    tags: { 1500: reconnect(at), 1580: [`#EXT-X-PROGRAM-DATE-TIME:${new Date(at + 400_000).toISOString()}`] },
  });
  expect(p.segments.find((s) => s.sq === 1500)).toMatchObject({ anchorDiscontinuity: true });
  expect(p.segments.find((s) => s.sq === 1580)).toMatchObject({ anchorSq: 1580, anchorDiscontinuity: false });
  expect(guard(p)).toMatch(/its anchor \(sq 1580\) is 11\.7 min before the live edge, less than 50 min/);
});

test("a marked anchor keeps the odd-segment rule: an odd segment after it blocks the window once 35 min old", () => {
  // The reconnect's first segment is odd (112 frames, as measured), 35.0+ min before the edge.
  const at = T + 3_600_000;
  const old = listing(1000, 720, { tags: { 1300: reconnect(at) }, durs: { 1300: "3.733333", 1301: "6.266666" } });
  expect(guard(old)).toMatch(
    /odd segment sq 1300 \(112 frames\) before the window started 35\.0 min before the live edge/,
  );
  const fresh = listing(1000, 720, { tags: { 1580: reconnect(at) }, durs: { 1580: "3.733333" } });
  expect(guard(fresh)).toBeNull();
});

test("the measured reconnect (android_vr, 2026-12-07 22:45Z): its snapshot 11 min later times a window", async () => {
  // test/fixtures/youtube-reanchor-itag95.m3u8: the 240 min android_vr listing fetched 2026-12-08T01:19Z (segment URIs
  // replaced by seg/<sq>.ts), with the reconnect at sq 4681158. Cut at sq 4681290, it is the playlist a verifier saw
  // 11 min after the reconnect; the window ends 5 min before that edge.
  const text = await Bun.file(new URL("./fixtures/youtube-reanchor-itag95.m3u8", import.meta.url)).text();
  const cut = (lastSq: number, drop = "") => {
    const lines = text.split("\n").filter((l) => l !== drop);
    return parseMediaPlaylist(
      lines.slice(0, lines.indexOf(`seg/${lastSq}.ts`) + 1).join("\n"),
      "https://x.invalid/",
      30,
    );
  };
  const snapshot = cut(4681290);
  expect(snapshot.segments[0]).toMatchObject({ sq: 4680127, anchorSq: 4680127, anchorDiscontinuity: false });
  expect(snapshot.segments.find((s) => s.sq === 4681158)).toMatchObject({
    anchorSq: 4681158,
    anchorDiscontinuity: true,
  });
  expect(guard(snapshot)).toBeNull();
  // Engine 0.4.0 read this snapshot as an ordinary anchor and refused it, as all three verifiers did that day.
  expect(guard(cut(4681290, "#EXT-X-DISCONTINUITY"))).toMatch(
    /its anchor \(sq 4681158\) is 1[01]\.\d min before the live edge, less than 50 min/,
  );
});
