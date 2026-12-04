// HLS media playlists, as YouTube live serves them.
//
// Time rule input: a segment's wall-clock start is the last #EXT-X-PROGRAM-DATE-TIME anchor plus the exact sum of the
// #EXTINF durations since it. All times are integer milliseconds; an EXTINF finer than 1 ms is refused rather than
// rounded, so every engine derives the same start for the same sq. A segment with no anchor (none yet, or a
// discontinuity without a new one) is untimed: it is listed, but nothing about the window can be concluded from it.
// YouTube's live playlists carry one PDT at the top and none after (S1), so every segment is timed.

import { parseRfc3339Ms, TimeError } from "./time";
import type { SegmentInfo } from "./window";

export class PlaylistError extends Error {
  override name = "PlaylistError";
}

/** A listed segment; `pdtMs` is null when no PDT anchor places it in time. */
export type PlaylistSegment = Omit<SegmentInfo, "pdtMs"> & { pdtMs: number | null; uri: string };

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

export function parseMediaPlaylist(text: string, baseUrl: string): MediaPlaylist {
  const lines = text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines[0] !== "#EXTM3U") throw new PlaylistError("not an M3U8 playlist");

  let mediaSequence: number | null = null;
  let anchorMs: number | null = null;
  let sinceAnchorMs = 0;
  // Tags seen since the last URI; they apply to the next segment, in any order.
  let durMs: number | null = null;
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
      sinceAnchorMs = 0;
      anchored = true;
    } else if (line.startsWith("#EXTINF:")) durMs = extinfMs(line.slice(8).split(",")[0]!);
    else if (line === "#EXT-X-ENDLIST") ended = true;
    else if (!line.startsWith("#")) {
      if (durMs === null) throw new PlaylistError("segment URI without #EXTINF");
      if (mediaSequence === null) throw new PlaylistError("segment before #EXT-X-MEDIA-SEQUENCE");
      const sq = mediaSequence + segments.length;
      // After a discontinuity the old anchor says nothing about the new timeline.
      if (discontinuity && !anchored) anchorMs = null;
      const inUri = line.match(/\/sq\/(\d+)\//);
      if (inUri && Number(inUri[1]) !== sq)
        throw new PlaylistError(`URI names sq ${inUri[1]}, playlist position ${sq}`);
      segments.push({
        sq,
        pdtMs: anchorMs === null ? null : anchorMs + sinceAnchorMs,
        durMs,
        uri: new URL(line, baseUrl).href,
      });
      sinceAnchorMs += durMs;
      durMs = null;
      discontinuity = anchored = false;
    }
  }
  return { segments, firstSq: segments[0]?.sq ?? null, lastSq: segments.at(-1)?.sq ?? null, ended };
}

function integer(s: string, what: string): number {
  if (!/^\d+$/.test(s)) throw new PlaylistError(`bad ${what}: ${s}`);
  return Number(s);
}

/** An EXTINF decimal-seconds duration as exact integer milliseconds. */
export function extinfMs(s: string): number {
  const m = s.match(/^(\d+)(?:\.(\d+))?$/);
  if (!m) throw new PlaylistError(`bad EXTINF duration: ${s}`);
  const frac = (m[2] ?? "").padEnd(3, "0");
  if (/[1-9]/.test(frac.slice(3))) throw new PlaylistError(`EXTINF ${s} is finer than 1 ms`);
  const ms = Number(m[1]) * 1000 + Number(frac.slice(0, 3));
  if (ms <= 0) throw new PlaylistError(`EXTINF ${s} is not positive`);
  return ms;
}
