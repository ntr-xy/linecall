// HLS media playlists, as YouTube live serves them.
//
// Time rule input. A segment holds a whole number of frames of the rung (segmentFrames: its #EXTINF to the µs, within
// 1 µs of a whole frame; YouTube prints 5.066666 for 152 frames at 30 fps). Its wall-clock start is the frame clock
// (frame-clock.ts frameTimeMs) run from the last #EXT-X-PROGRAM-DATE-TIME anchor: anchor + floor(cf · 1000 / fps),
// cf being the frames since the anchor; its duration is its end's start minus its own. The start is `exact` when
// cf · 1000 / fps is a whole number of ms (always, on a playlist of whole-ms segments); otherwise it is floored, and a
// window whose first segment it is is not timed from this playlist (youtube.ts). YouTube prints a PDT as the
// frame-accurate time rounded to the ms (measured 2026-12-06: a 1 h playlist's head printed …991 where a 4 h one's
// anchor plus the exact frames since gives …990.667), and an anchor is such a rounding itself, so a floored start
// need not be what a playlist anchored at that segment prints; an exact one is.
//
// A segment with no anchor (none yet, or a discontinuity without a new one) is untimed: it is listed, but nothing
// about the window can be concluded from it. So is a segment whose EXTINF is refused, and every segment after it up to
// the next anchor: no frame count, so no time. YouTube's live playlists carry one PDT at the top and none after (S1).

import { frameTimeMs } from "./frame-clock";
import { parseRfc3339Ms, TimeError } from "./time";

export class PlaylistError extends Error {
  override name = "PlaylistError";
}

/**
 * A listed segment. A timed one has its start and duration (ms) and whether the start is exact, a whole number of ms
 * after its anchor; an untimed one (no anchor places it, or no frame count) has neither.
 */
export type PlaylistSegment = { sq: number; uri: string } & (
  { pdtMs: number; durMs: number; exact: boolean } | { pdtMs: null; durMs: null }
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
      if (anchorMs === null || extinf.frames === null) segments.push({ sq, uri, pdtMs: null, durMs: null });
      else {
        const start = startAfter(anchorMs, cf, fps);
        cf += extinf.frames;
        const endMs = startAfter(anchorMs, cf, fps).pdtMs;
        segments.push({ sq, uri, pdtMs: start.pdtMs, durMs: endMs - start.pdtMs, exact: start.exact });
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
 * The time advance: where the frame `cf` frames after an anchor at `anchorMs` starts, on the frame clock
 * (anchorMs + floor(cf · 1000 / fps)), and whether that is exact (cf · 1000 a multiple of fps) rather than floored.
 */
export function startAfter(anchorMs: number, cf: number, fps: number): { pdtMs: number; exact: boolean } {
  return { pdtMs: frameTimeMs({ offsetMs: anchorMs, fps }, cf), exact: (cf * 1000) % fps === 0 };
}
