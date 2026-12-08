// HLS media playlists, as YouTube live serves them.
//
// Time rule input. A segment holds a whole number of frames of the rung (segmentFrames: its #EXTINF to the µs, within
// 1 µs of a whole frame; YouTube prints 5.066666 for 152 frames at 30 fps). Every timed segment starts at the last
// #EXT-X-PROGRAM-DATE-TIME anchor plus the frames since it, to the nearest ms (startAfter), and lasts to the next such
// start (the last one to its own end, by the same rule). YouTube prints a PDT as the frame-accurate time rounded to the
// ms (measured 2026-12-06: android_vr's anchor plus the exact frames to default's head is …990.667, and default prints
// …991). An anchor is itself such a rounding, of a frame time whose sub-ms phase is unknown once any odd segment has
// passed, so two clients anchored on either side of an odd segment may time the segments after it 1 ms apart; two
// anchors with no odd segment between them time every segment alike. Which snapshot may time a window is the time
// guard's (time-guard.ts). On whole-ms segments the rule is the exact sum.
//
// A segment with no anchor (none yet, or a discontinuity without a new one) is untimed: it is listed, but nothing
// about the window can be concluded from it. So is a segment whose EXTINF is refused, and every segment after it up to
// the next anchor: no frame count, so no time. YouTube's live playlists carry one PDT at the top, and a new one where
// the camera's ingest reconnected: an #EXT-X-DISCONTINUITY and a PDT on the same segment (measured 2026-12-07, three
// times; about 2.6 a day over the stream's life by its DISCONTINUITY-SEQUENCE). Such an anchor is marked
// (`anchorDiscontinuity`): the playlist itself says the timeline starts there, which the time guard relies on.

import { parseRfc3339Ms, TimeError } from "./time";

export class PlaylistError extends Error {
  override name = "PlaylistError";
}

/**
 * A listed segment: its frames (null if its EXTINF is refused), and timed (start and duration, ms, the sq of the
 * segment its PDT anchor tags, and whether that segment also carries #EXT-X-DISCONTINUITY) or untimed when no anchor
 * places it or a length before it is unknown.
 */
export type PlaylistSegment = { sq: number; uri: string; frames: number | null } & (
  { pdtMs: number; durMs: number; anchorSq: number; anchorDiscontinuity: boolean } | { pdtMs: null; durMs: null }
);

export type MediaPlaylist = {
  /** Every listed segment, ascending sq from #EXT-X-MEDIA-SEQUENCE, timed or not. */
  segments: PlaylistSegment[];
  /** The first and last listed sq (null for an empty playlist): what the feed serves now, from the DVR head to the live edge. */
  firstSq: number | null;
  lastSq: number | null;
  /** #EXT-X-ENDLIST: the stream has ended and no segment will be added. */
  ended: boolean;
};

const PDT = "#EXT-X-PROGRAM-DATE-TIME:";

/** A playlist of a rung of `fps` frames per second. */
export function parseMediaPlaylist(text: string, baseUrl: string, fps: number): MediaPlaylist {
  const lines = text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines[0] !== "#EXTM3U") throw new PlaylistError("not an M3U8 playlist");

  let mediaSequence: number | null = null;
  let anchorMs: number | null = null;
  let anchorSq = 0;
  let anchorDiscontinuity = false;
  /** Frames since the anchor. */
  let cf = 0;
  // Tags seen since the last URI; they apply to the next segment, in any order. `frames` is null for a refused EXTINF.
  let extinf: { frames: number | null } | null = null;
  let discontinuity = false;
  let anchored = false;
  let ended = false;
  const segments: PlaylistSegment[] = [];

  for (const line of lines) {
    if (line.startsWith("#EXT-X-MEDIA-SEQUENCE:")) mediaSequence = integer(line.slice(22), "MEDIA-SEQUENCE");
    else if (line === "#EXT-X-DISCONTINUITY") discontinuity = true;
    else if (line.startsWith(PDT)) {
      try {
        anchorMs = parseRfc3339Ms(line.slice(PDT.length));
      } catch (e) {
        if (e instanceof TimeError) throw new PlaylistError(`bad PROGRAM-DATE-TIME: ${e.message}`);
        throw e;
      }
      cf = 0;
      anchored = true;
    } else if (line.startsWith("#EXTINF:")) extinf = { frames: extinfFrames(line.slice(8).split(",")[0]!, fps) };
    else if (line === "#EXT-X-ENDLIST") ended = true;
    else if (!line.startsWith("#")) {
      if (extinf === null) throw new PlaylistError("segment URI without #EXTINF");
      if (mediaSequence === null) throw new PlaylistError("segment before #EXT-X-MEDIA-SEQUENCE");
      const sq = mediaSequence + segments.length;
      // After a discontinuity the old anchor says nothing about the new timeline; after a segment of no known length,
      // neither does it about the segments that follow.
      if ((discontinuity && !anchored) || extinf.frames === null) anchorMs = null;
      const inUri = line.match(/\/sq\/(\d+)\//);
      if (inUri && Number(inUri[1]) !== sq)
        throw new PlaylistError(`URI names sq ${inUri[1]}, playlist position ${sq}`);
      const uri = new URL(line, baseUrl).href;
      const { frames } = extinf;
      if (anchored) {
        anchorSq = sq;
        anchorDiscontinuity = discontinuity;
      }
      if (anchorMs === null || frames === null) segments.push({ sq, uri, frames, pdtMs: null, durMs: null });
      else {
        const pdtMs = startAfter(anchorMs, cf, fps);
        cf += frames;
        const durMs = startAfter(anchorMs, cf, fps) - pdtMs;
        segments.push({ sq, uri, frames, pdtMs, durMs, anchorSq, anchorDiscontinuity });
      }
      extinf = null;
      discontinuity = anchored = false;
    }
  }
  return { segments, firstSq: segments[0]?.sq ?? null, lastSq: segments.at(-1)?.sq ?? null, ended };
}

function integer(s: string, what: string): number {
  if (!/^\d+$/.test(s)) throw new PlaylistError(`bad ${what}: ${s}`);
  return Number(s);
}

/** An EXTINF's frames at `fps` (segmentFrames of its µs), or null if it is refused. */
function extinfFrames(s: string, fps: number): number | null {
  try {
    return segmentFrames(extinfUs(s), fps);
  } catch (e) {
    if (e instanceof PlaylistError) return null;
    throw e;
  }
}

/** An EXTINF decimal-seconds duration as exact integer µs; PlaylistError for anything but digits with ≤ 6 decimals. */
export function extinfUs(s: string): number {
  const m = s.match(/^(\d+)(?:\.(\d{1,6}))?$/);
  if (!m) throw new PlaylistError(`bad EXTINF duration: ${s} (decimal seconds to at most 6 places)`);
  return Number(m[1]) * 1_000_000 + Number((m[2] ?? "").padEnd(6, "0"));
}

/**
 * The frames of a segment of `us` µs at `fps`: round(us · fps / 10⁶), accepted iff at least one and within 1 µs of
 * that whole number of frames (|us · fps − frames · 10⁶| ≤ fps), which a duration printed to the µs always is.
 * PlaylistError otherwise.
 */
export function segmentFrames(us: number, fps: number): number {
  if (!Number.isSafeInteger(us) || us < 0) throw new PlaylistError(`a duration of ${us} µs is not a whole number`);
  const frames = Math.round((us * fps) / 1_000_000);
  if (frames < 1 || Math.abs(us * fps - frames * 1_000_000) > fps)
    throw new PlaylistError(`${us} µs at ${fps} fps is not a whole number of frames`);
  return frames;
}

/**
 * The time advance: the start of the frame `cf` frames after an anchor at `anchorMs`, to the nearest ms, halves up:
 * R(anchorMs · fps + cf · 1000, fps), R(n, d) = floor((2n + d) / 2d), in exact integer arithmetic. (At 30 fps no half
 * occurs; at 48 fps, frame 3 is 62.5 ms in.)
 */
export function startAfter(anchorMs: number, cf: number, fps: number): number {
  const d = BigInt(fps);
  const n = BigInt(anchorMs) * d + BigInt(cf) * 1000n;
  const [num, den] = [2n * n + d, 2n * d];
  const q = num / den;
  return Number(num % den !== 0n && num < 0n ? q - 1n : q);
}
