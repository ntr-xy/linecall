// When a playlist's times may be committed for a window: the guard every client's plan passes (TRACKER-DECISIONS.md,
// "the frame time base", as amended by the guard).
//
// A playlist times its segments from its PDT anchor, taken as exact (hls.ts startAfter). The anchor is YouTube's
// rounding of a frame-accurate time whose sub-ms phase is unknown: an odd segment (one that is not a whole number of
// ms) shifts the phase of every later frame. Two anchors with no odd segment between them differ by whole ms and time
// every segment identically; two verifiers whose anchors lie on either side of an odd segment O may differ by 1 ms
// after it. So a client's plan is used only if, measured in media time (summed EXTINF frames) in the one playlist
// snapshot it was planned from, with the live edge the end of its last listed segment:
//   1. the window ends at most LAG_MS before the live edge (lag);
//   2. the anchor is at least DEPTH_MS before the live edge (depth), unless the playlist marks it as the start of a
//      timeline: an #EXT-X-DISCONTINUITY with its own PDT on the anchor's segment (a reconnected ingest; hls.ts). A
//      head anchor gets no exception: nothing tells a stream's true first segment from a playlist head;
//   3. every odd segment from the anchor to the window's start started less than ODD_AGE_MS before the live edge;
//   4. the window's segments are timed from one anchor, every segment from it through the window timed.
// Why it suffices: let V1 and V2 both pass for one window with an odd O between their anchors, a1 < O < a2. V2's
// anchor is ≥ DEPTH_MS before its edge and its window ends ≤ LAG_MS before it, so a2 is ≥ DEPTH_MS − LAG_MS before
// the window's end; the tracking range (window + preroll + postroll) plus a segment at either end is shorter than
// that, so a2, and O, precede V1's first segment, and V1 sees O between its anchor and the window: O's age at V1's
// edge is < ODD_AGE_MS. The two may select windows ending one segment apart (starts 1 ms apart at a boundary), so their edges
// are within LAG_MS + one segment, and O's age at V2's edge is < ODD_AGE_MS + LAG_MS + one segment. V2's anchor is
// after O, so V2's depth is less than that, ≤ DEPTH_MS, against (2), which binds a2 because a2 cannot be a marked
// anchor: if it were, V1's window (within one segment of V2's at either end, 14 segments long, so sharing segments
// at or after a2 with it) would include a segment at or after a2 while its anchor a1 precedes a2; V1's playlist then
// lists a2's segment with its DISCONTINUITY and PDT (the tags are the stream's, the same in every client: both
// clients named the same marked anchor on 2026-12-07), so that segment is anchored at a2, not a1, against (4). So
// all verifiers that pass time the window identically, whatever the number of odd segments and their phases. Constants: DEPTH_MS ≥ ODD_AGE_MS + LAG_MS with
// a 5 min margin (it covers one 5 s segment, and a 70 s tracking range plus two segments), and below the 60 min the
// default client lists (720 segments, measured 2026-12-06 at 21:48Z and 23:01Z; android_vr lists 2880, 240 min).
//
// Timing dependency: the verifier's last read is commitMarginSecs (45 s) before the commit deadline, so a late retry
// passes (1) only while observe + commit − 45 s − (window + postroll) ≤ LAG_MS: 90 + 480 − 45 − 65 = 460 s today.
// Longer phases (the oracle config, operators/admin manifest.ts) make late retries abstain; nothing checks it, as the
// phases and LAG_MS meet in no single place (TRACKER-DECISIONS.md, "the frame time base").

import type { MediaPlaylist, PlaylistSegment } from "./hls";

export const LAG_MS = 10 * 60_000;
export const ODD_AGE_MS = 35 * 60_000;
export const DEPTH_MS = 50 * 60_000;

/** An odd segment: its frames are not a whole number of ms. */
export const isOdd = (frames: number, fps: number) => (frames * 1000) % fps !== 0;

/**
 * Why `playlist` may not time the window of its timed segments `firstSq`..`lastSq` (rules 1–4 above), or null if it
 * may. Every quantity is integer frames, compared with the constants as frames · 1000 against ms · fps.
 */
export function guardIssue(playlist: MediaPlaylist, firstSq: number, lastSq: number, fps: number): string | null {
  const head = playlist.firstSq!;
  const at = (sq: number): PlaylistSegment => playlist.segments[sq - head]!;
  const first = at(firstSq);
  if (first.pdtMs === null) throw new Error(`sq ${firstSq} is not timed`);
  const anchor = first.anchorSq;
  for (let sq = anchor; sq <= lastSq; sq++) {
    const s = at(sq);
    if (s.pdtMs === null || s.anchorSq !== anchor)
      return `the window is not one timed run from its anchor (sq ${anchor}): sq ${sq} is ${s.pdtMs === null ? "untimed" : `anchored at sq ${s.anchorSq}`}`;
  }
  // Frames from the anchor to the start of each segment, and to the live edge.
  const startOf = new Map<number, number>();
  let edge = 0;
  for (let sq = anchor; sq <= playlist.lastSq!; sq++) {
    const { frames } = at(sq);
    if (frames === null) return `sq ${sq}'s length is unknown, so the live edge is not measured`;
    startOf.set(sq, edge);
    edge += frames;
  }
  const min = (f: number) => `${((f * 1000) / fps / 60_000).toFixed(1)} min`;
  const lag = edge - startOf.get(lastSq)! - at(lastSq).frames!;
  if (lag * 1000 > LAG_MS * fps)
    return `the window ends ${min(lag)} before the live edge, more than ${LAG_MS / 60_000} min`;
  // Rule 2: a marked anchor (a DISCONTINUITY with its own PDT) is a timeline's start, so its depth does not matter,
  // unless it is the listing's head: a server may print tags on its head, so a head is never taken as marked.
  const marked = first.anchorDiscontinuity && anchor !== head;
  if (!marked && edge * 1000 < DEPTH_MS * fps)
    return `its anchor (sq ${anchor}) is ${min(edge)} before the live edge, less than ${DEPTH_MS / 60_000} min`;
  for (let sq = anchor; sq < firstSq; sq++) {
    const age = edge - startOf.get(sq)!;
    if (isOdd(at(sq).frames!, fps) && age * 1000 >= ODD_AGE_MS * fps)
      return `odd segment sq ${sq} (${at(sq).frames} frames) before the window started ${min(age)} before the live edge, not under ${ODD_AGE_MS / 60_000} min`;
  }
  return null;
}
