// YouTube live HLS as a SegmentSource.
//
// A segment's durable identity is (video, rung, sq): its URL is a short-lived signed capability from one manifest
// resolution, revoked (403) unpredictably. So segments are fetched by sq, and a refused URL re-resolves the manifest.
// The rendition (itag) is whichever HLS format carries the spec's rung exactly; it differs by client (the default
// client serves video-only itag 232 for 720p30 avc1.4d401f, android_vr the muxed itag 95), and the evidence is the
// video payload, so either satisfies the spec. Clients are tried in order (default, then android_vr, which also has
// the deeper DVR window). Signed URLs are bound to the resolving IP, so resolution and every fetch use one address
// family.

import type { Spec } from "@parallax/core";
import { FeedUnavailable, SegmentDefect, SegmentUnavailable, WindowNotReady } from "./errors";
import { parseMediaPlaylist, PlaylistError, type MediaPlaylist, type PlaylistSegment } from "./hls";
import type { SegmentSource } from "./pipeline";
import { validateSegment, type FetchedSegment } from "./segment";
import { iso, type SegmentInfo, type TimeRange } from "./window";

export type Rung = Spec["source"]["rung"];
export type Family = 4 | 6;

/** The parts of a yt-dlp format entry used here. */
export type YtFormat = {
  format_id: string;
  protocol?: string;
  width?: number | null;
  height?: number | null;
  fps?: number | null;
  vcodec?: string | null;
  acodec?: string | null;
  url?: string;
  http_headers?: Record<string, string>;
};

export type HttpResponse = { status: number; body: Uint8Array };

/** How the source reaches YouTube. The defaults are yt-dlp and curl; tests substitute fakes. */
export type YouTubeTransport = {
  /** The formats a player client offers for a live video. Throws if the video cannot be resolved. */
  formats(video: string, client: string): Promise<YtFormat[]>;
  /** GET with bounded redirects. Throws only on transport failure (no HTTP status). */
  get(url: string, headers: Record<string, string>): Promise<HttpResponse>;
  sleep(ms: number): Promise<void>;
};

export type YouTubeOptions = {
  clients?: readonly string[];
  /** Fetch attempts per segment per client. */
  attempts?: number;
  transport: YouTubeTransport;
  log?: (line: string) => void;
};

export const DEFAULT_CLIENTS = ["default", "android_vr"] as const;

/** The HLS formats that carry exactly this rung (codec compared case-insensitively, as RFC 6381 hex is). */
export function renditionsFor(formats: readonly YtFormat[], rung: Rung): YtFormat[] {
  return formats
    .filter(
      (f) =>
        f.protocol?.startsWith("m3u8") &&
        typeof f.url === "string" &&
        f.width === rung.width &&
        f.height === rung.height &&
        f.fps === rung.fps &&
        f.vcodec?.toLowerCase() === rung.codec,
    )
    .sort(
      (a, b) => Number(a.acodec !== "none") - Number(b.acodec !== "none") || Number(a.format_id) - Number(b.format_id),
    );
}

type Session = {
  client: string;
  itag: string;
  headers: Record<string, string>;
  manifestUrl: string;
  playlist: MediaPlaylist;
  bySq: Map<number, PlaylistSegment>;
};

export class YouTubeSource implements SegmentSource {
  readonly description: string;
  private readonly clients: readonly string[];
  private readonly attempts: number;
  private readonly t: YouTubeTransport;
  private readonly log: (line: string) => void;
  /** Per client, once resolved. */
  private readonly sessions = new Map<string, Session>();
  /** The client whose playlist the window was planned from; fetches start there. */
  private primary = 0;

  constructor(
    readonly video: string,
    readonly rung: Rung,
    opts: YouTubeOptions,
  ) {
    this.clients = opts.clients ?? DEFAULT_CLIENTS;
    this.attempts = opts.attempts ?? 5;
    this.t = opts.transport;
    this.log = opts.log ?? (() => {});
    this.description = `youtube ${video} ${rung.width}x${rung.height}@${rung.fps} ${rung.codec}`;
  }

  /**
   * The playlist of the first client whose DVR window reaches back to `range.startMs` (else of the client reaching
   * furthest back, so planning reports the footage as missing). WindowNotReady if the range ends past the live edge.
   */
  async index(range: TimeRange): Promise<SegmentInfo[]> {
    const failures: string[] = [];
    let best: { i: number; s: Session } | null = null;
    for (const [i, client] of this.clients.entries()) {
      let s: Session;
      try {
        s = await this.resolve(client);
      } catch (e) {
        if (!(e instanceof FeedUnavailable)) throw e;
        failures.push(e.message);
        continue;
      }
      const segs = s.playlist.segments;
      const last = segs.at(-1);
      if (!last) {
        failures.push(`${client}: empty playlist`);
        continue;
      }
      const liveEdge = last.pdtMs + last.durMs;
      if (!s.playlist.ended && liveEdge < range.endMs)
        throw new WindowNotReady(
          `live edge is ${iso(liveEdge)}; the window needs footage to ${iso(range.endMs)}`,
          range.endMs,
        );
      if (!best || segs[0]!.pdtMs < best.s.playlist.segments[0]!.pdtMs) best = { i, s };
      if (segs[0]!.pdtMs <= range.startMs) break;
      this.log(`${client}: DVR starts ${iso(segs[0]!.pdtMs)}, after ${iso(range.startMs)}; trying the next client`);
    }
    if (!best) throw new FeedUnavailable(`${this.video}: no client could read the feed: ${failures.join(" | ")}`);
    this.primary = best.i;
    this.log(`planning from ${best.s.client} itag ${best.s.itag}`);
    return best.s.playlist.segments.map(({ sq, pdtMs, durMs }) => ({ sq, pdtMs, durMs }));
  }

  /** Fetch by sq from the planning client, then the others; 403 re-resolves, defective bodies are retried. */
  async fetch(segment: SegmentInfo): Promise<FetchedSegment> {
    const problems: string[] = [];
    const order = [...this.clients.slice(this.primary), ...this.clients.slice(0, this.primary)];
    for (const client of order) {
      for (let attempt = 1; attempt <= this.attempts; attempt++) {
        let s: Session;
        try {
          s = this.sessions.get(client) ?? (await this.resolve(client));
          if (!s.bySq.has(segment.sq) && attempt === 1) s = await this.resolve(client); // a newer manifest may list it
        } catch (e) {
          if (!(e instanceof FeedUnavailable)) throw e;
          problems.push(e.message);
          break;
        }
        const listed = s.bySq.get(segment.sq);
        if (!listed) {
          problems.push(`${client}: sq ${segment.sq} not in its playlist`);
          break;
        }
        if (listed.pdtMs !== segment.pdtMs || listed.durMs !== segment.durMs)
          throw new Error(
            `sq ${segment.sq}: ${client} times it ${listed.pdtMs}+${listed.durMs}, planned ${segment.pdtMs}+${segment.durMs}`,
          );
        const outcome = await this.attempt(s, listed);
        if (outcome.ok) return { ...segment, bytes: outcome.bytes, payloadHash: outcome.payloadHash };
        problems.push(`${client} #${attempt}: ${outcome.problem}`);
        this.log(`sq ${segment.sq}: ${client} attempt ${attempt}: ${outcome.problem}`);
        if (outcome.refused) {
          // The signed URL was revoked: a fresh resolution hands out new ones.
          try {
            await this.resolve(client);
          } catch (e) {
            if (!(e instanceof FeedUnavailable)) throw e;
            problems.push(e.message);
            break;
          }
        } else await this.t.sleep(500 * 2 ** (attempt - 1));
      }
    }
    throw new SegmentUnavailable(`sq ${segment.sq}: ${problems.join(" | ")}`);
  }

  /** One GET: the validated segment, or why not (`refused`: the URL itself was refused, 403). */
  private async attempt(
    s: Session,
    seg: PlaylistSegment,
  ): Promise<
    { ok: true; bytes: Uint8Array; payloadHash: Uint8Array } | { ok: false; problem: string; refused: boolean }
  > {
    let res: HttpResponse;
    try {
      res = await this.t.get(seg.uri, s.headers);
    } catch (e) {
      return { ok: false, problem: `transport: ${(e as Error).message}`, refused: false };
    }
    if (res.status !== 200) return { ok: false, problem: `HTTP ${res.status}`, refused: res.status === 403 };
    try {
      return { ok: true, bytes: res.body, payloadHash: validateSegment(res.body, seg, this.rung.fps) };
    } catch (e) {
      if (e instanceof SegmentDefect) return { ok: false, problem: e.message, refused: false };
      throw e;
    }
  }

  /** Resolve the client's rendition for the rung and load its playlist. FeedUnavailable on any failure. */
  private async resolve(client: string): Promise<Session> {
    let formats: YtFormat[];
    try {
      formats = await this.t.formats(this.video, client);
    } catch (e) {
      throw new FeedUnavailable(`${client}: ${(e as Error).message}`);
    }
    const f = renditionsFor(formats, this.rung)[0];
    if (!f?.url) throw new FeedUnavailable(`${client}: no HLS format carries ${this.description}`);
    const res = await this.t.get(f.url, f.http_headers ?? {}).catch((e: Error) => {
      throw new FeedUnavailable(`${client}: playlist: ${e.message}`);
    });
    if (res.status !== 200) throw new FeedUnavailable(`${client}: playlist: HTTP ${res.status}`);
    let playlist: MediaPlaylist;
    try {
      playlist = parseMediaPlaylist(new TextDecoder().decode(res.body), f.url);
    } catch (e) {
      if (e instanceof PlaylistError) throw new FeedUnavailable(`${client} itag ${f.format_id}: ${e.message}`);
      throw e;
    }
    const s: Session = {
      client,
      itag: f.format_id,
      headers: f.http_headers ?? {},
      manifestUrl: f.url,
      playlist,
      bySq: new Map(playlist.segments.map((p) => [p.sq, p])),
    };
    this.sessions.set(client, s);
    return s;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The real transport: the pinned yt-dlp for resolution, curl for HTTP, both over one address family.

export function cliTransport(opts: { ytDlp: string; family: Family; env?: Record<string, string> }): YouTubeTransport {
  return {
    async formats(video, client) {
      const proc = Bun.spawn(
        [
          opts.ytDlp,
          `-${opts.family}`,
          ...["--no-warnings", "--extractor-args", `youtube:player_client=${client}`, "-J"],
          `https://www.youtube.com/watch?v=${video}`,
        ],
        { stdout: "pipe", stderr: "pipe", env: opts.env ?? process.env },
      );
      const [out, err, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      if (code !== 0) throw new Error(`yt-dlp exit ${code}: ${err.trim().split("\n").at(-1)}`);
      const info = JSON.parse(out) as { formats?: YtFormat[] };
      return info.formats ?? [];
    },
    async get(url, headers) {
      const proc = Bun.spawn(
        [
          "curl",
          `-${opts.family}`,
          ...["-sS", "-L", "--max-redirs", "5", "--max-time", "60", "-w", "%{stderr}%{http_code}"],
          ...Object.entries(headers).flatMap(([k, v]) => ["-H", `${k}: ${v}`]),
          url,
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      const [body, err, code] = await Promise.all([
        new Response(proc.stdout).bytes(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      if (code !== 0) throw new Error(`curl exit ${code}: ${err.trim()}`);
      return { status: Number(err.trim().slice(-3)), body };
    },
    sleep: (ms) => Bun.sleep(ms),
  };
}
