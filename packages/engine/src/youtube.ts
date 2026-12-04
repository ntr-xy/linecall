// YouTube live HLS as a SegmentSource.
//
// A segment's durable identity is (video, rung, sq): its URL is a short-lived signed capability from one manifest
// resolution, revoked (403) unpredictably. So segments are fetched by sq, and a refused URL re-resolves the manifest.
// The rendition (itag) is whichever HLS format carries the spec's rung exactly; it differs by client (the default
// client serves video-only itag 232 for 720p30 avc1.4d401f, android_vr the muxed itag 95), and the evidence is the
// video payload, so either satisfies the spec. Clients are tried in order (default, then android_vr, which also has
// the deeper DVR window). Signed URLs are bound to the resolving IP, so resolution and every fetch use one address
// family.
//
// Failures are classified by errors.ts: only what YouTube positively says about the feed becomes FeedDown or
// FootageMissing, and only when every client gave a positive answer; anything this machine could not find out is
// SourceUnreachable. Every playlist any client returns must place each sq at the same time (FeedInconsistent).

import type { Spec, TrackingRange } from "@parallax/core";
import {
  FeedDown,
  FeedInconsistent,
  FootageMissing,
  SegmentDefect,
  SourceUnreachable,
  WindowNotReady,
  WrongRung,
} from "./errors";
import { parseMediaPlaylist, PlaylistError, type MediaPlaylist, type PlaylistSegment } from "./hls";
import type { SegmentSource } from "./pipeline";
import { runTool, ToolFailure } from "./proc";
import { validateSegment, type FetchedSegment } from "./segment";
import { iso, selectWindow, type SegmentInfo } from "./window";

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

/** What one client's resolution of the video says. */
export type Resolution = { liveStatus: string | null; formats: YtFormat[] };

export type HttpResponse = { status: number; body: Uint8Array };

/** How the source reaches YouTube. The defaults are yt-dlp and curl; tests substitute fakes. */
export type YouTubeTransport = {
  /** Throws FeedDown when YouTube's answer says the video is down, SourceUnreachable for anything else. */
  resolve(video: string, client: string): Promise<Resolution>;
  /** GET with bounded redirects. Throws SourceUnreachable when no HTTP status was obtained. */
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
  playlist: MediaPlaylist;
  bySq: Map<number, PlaylistSegment>;
};

/** One client's answer for one segment. `lacks` is positive evidence; `unreachable` is not. */
type ClientOutcome =
  | { kind: "got"; bytes: Uint8Array; payloadHash: Uint8Array }
  | { kind: "lacks"; why: string }
  | { kind: "unreachable"; why: string };

export class YouTubeSource implements SegmentSource {
  readonly description: string;
  private readonly clients: readonly string[];
  private readonly attempts: number;
  private readonly t: YouTubeTransport;
  private readonly log: (line: string) => void;
  /** Per client, the latest resolution. */
  private readonly sessions = new Map<string, Session>();
  /** Every sq any playlist has listed, with its time and the client that listed it first. */
  private readonly known = new Map<number, { pdtMs: number; durMs: number; client: string }>();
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

  /** The segments covering `range` from the first client whose playlist covers it. */
  async plan(range: TrackingRange): Promise<SegmentInfo[]> {
    const down: string[] = [];
    const missing: string[] = [];
    const unreachable: string[] = [];
    for (const [i, client] of this.clients.entries()) {
      let s: Session;
      try {
        s = await this.resolve(client);
      } catch (e) {
        if (e instanceof FeedDown) down.push(e.message);
        else if (e instanceof SourceUnreachable) unreachable.push(e.message);
        else throw e;
        continue;
      }
      const sel = selectWindow(s.playlist.segments, range);
      if (sel.ok) {
        this.primary = i;
        this.log(`planning from ${client} itag ${s.itag}`);
        return sel.segments.map(({ sq, pdtMs, durMs }) => ({ sq, pdtMs, durMs }));
      }
      switch (sel.shortfall) {
        case "endsEarly":
          if (!s.playlist.ended) throw new WindowNotReady(`${client}: ${sel.reason}`, range.endMs);
          down.push(`${client}: the stream ended: ${sel.reason}`);
          break;
        case "broken":
          down.push(`${client}: ${sel.reason}`);
          break;
        case "startsLate":
          missing.push(`${client}: outside its DVR window: ${sel.reason}`);
          this.log(`${client}: DVR does not reach ${iso(range.beginMs)}; trying the next client`);
      }
    }
    const all = [...down, ...missing, ...unreachable].join(" | ");
    if (unreachable.length) throw new SourceUnreachable(`${this.video}: ${all}`);
    if (down.length) throw new FeedDown(`${this.video}: ${all}`);
    throw new FootageMissing(`${this.video}: ${all}`);
  }

  /** Fetch by sq from the planning client, then the others. */
  async fetch(segment: SegmentInfo): Promise<FetchedSegment> {
    const order = [...this.clients.slice(this.primary), ...this.clients.slice(0, this.primary)];
    const outcomes: ClientOutcome[] = [];
    for (const client of order) {
      const o = await this.fetchFrom(client, segment);
      if (o.kind === "got") return { ...segment, bytes: o.bytes, payloadHash: o.payloadHash };
      this.log(`sq ${segment.sq}: ${client}: ${o.why}`);
      outcomes.push(o);
    }
    const why = `sq ${segment.sq}: ${outcomes.map((o) => (o.kind === "got" ? "" : o.why)).join(" | ")}`;
    if (outcomes.every((o) => o.kind === "lacks")) throw new FootageMissing(why);
    throw new SourceUnreachable(why);
  }

  private async fetchFrom(client: string, segment: SegmentInfo): Promise<ClientOutcome> {
    const problems: string[] = [];
    let fresh = false; // resolved during this fetch, so its playlist is current
    const reresolve = async (): Promise<ClientOutcome | null> => {
      try {
        await this.resolve(client);
        fresh = true;
        return null;
      } catch (e) {
        if (e instanceof FeedDown) return { kind: "lacks", why: `${client}: ${e.message}` };
        if (e instanceof SourceUnreachable) return { kind: "unreachable", why: `${client}: ${e.message}` };
        throw e;
      }
    };
    for (let attempt = 1; attempt <= this.attempts; attempt++) {
      if (!this.sessions.has(client)) {
        const failed = await reresolve();
        if (failed) return failed;
      }
      const listed = this.sessions.get(client)!.bySq.get(segment.sq);
      if (!listed) {
        if (fresh) return { kind: "lacks", why: `${client}: sq ${segment.sq} is not in its current playlist` };
        const failed = await reresolve(); // an older playlist may simply predate the segment
        if (failed) return failed;
        continue;
      }
      let res: HttpResponse;
      try {
        res = await this.t.get(listed.uri, this.sessions.get(client)!.headers);
      } catch (e) {
        if (!(e instanceof SourceUnreachable)) throw e;
        problems.push(e.message);
        await this.t.sleep(backoff(attempt));
        continue;
      }
      if (res.status === 200) {
        try {
          return { kind: "got", bytes: res.body, payloadHash: validateSegment(res.body, segment, this.rung) };
        } catch (e) {
          if (e instanceof WrongRung) return { kind: "lacks", why: `${client}: ${e.message}` };
          if (!(e instanceof SegmentDefect)) throw e;
          problems.push(e.message);
        }
      } else if (res.status === 404 || res.status === 410)
        return { kind: "lacks", why: `${client}: sq ${segment.sq}: HTTP ${res.status}` };
      else if (res.status === 403) {
        problems.push("HTTP 403"); // the signed URL was revoked: a fresh resolution hands out new ones
        const failed = await reresolve();
        if (failed) return failed;
        continue;
      } else problems.push(`HTTP ${res.status}`);
      await this.t.sleep(backoff(attempt));
    }
    return { kind: "unreachable", why: `${client}: ${problems.join(", ")}` };
  }

  /** Resolve the client's rendition for the rung and load its playlist. */
  private async resolve(client: string): Promise<Session> {
    const r = await this.t.resolve(this.video, client);
    if (r.liveStatus !== "is_live")
      throw new FeedDown(`${client}: YouTube reports ${r.liveStatus ?? "no live status"}`);
    const f = renditionsFor(r.formats, this.rung)[0];
    if (!f?.url) throw new FeedDown(`${client}: no HLS format carries ${this.description}`);
    const res = await this.t.get(f.url, f.http_headers ?? {});
    if (res.status !== 200) throw new SourceUnreachable(`${client}: playlist: HTTP ${res.status}`);
    let playlist: MediaPlaylist;
    try {
      playlist = parseMediaPlaylist(new TextDecoder().decode(res.body), f.url);
    } catch (e) {
      if (e instanceof PlaylistError) throw new FeedDown(`${client} itag ${f.format_id}: ${e.message}`);
      throw e;
    }
    for (const p of playlist.segments) {
      const k = this.known.get(p.sq);
      if (!k) this.known.set(p.sq, { pdtMs: p.pdtMs, durMs: p.durMs, client });
      else if (k.pdtMs !== p.pdtMs || k.durMs !== p.durMs)
        throw new FeedInconsistent(
          `sq ${p.sq}: ${k.client} places it at ${iso(k.pdtMs)} for ${k.durMs} ms, ${client} at ${iso(p.pdtMs)} for ${p.durMs} ms`,
        );
    }
    const s: Session = {
      client,
      itag: f.format_id,
      headers: f.http_headers ?? {},
      playlist,
      bySq: new Map(playlist.segments.map((p) => [p.sq, p])),
    };
    this.sessions.set(client, s);
    return s;
  }
}

const backoff = (attempt: number) => 500 * 2 ** (attempt - 1);

// ---------------------------------------------------------------------------------------------------------------
// The real transport: the pinned yt-dlp for resolution, curl for HTTP, both over one address family, both ignoring
// user configuration, both with deadlines.

/** yt-dlp error lines that are YouTube's own statement that the video is not available as a live stream. */
const FEED_DOWN_ERRORS = [
  /This live event will begin in/,
  /Premieres in/,
  /This video is private/,
  /This video has been removed/,
  /Video unavailable(?!.*in your country)/,
];

/** FeedDown iff yt-dlp's error is YouTube's own statement about the video; everything else is unreachable. */
export function classifyYtDlpError(stderr: string): FeedDown | SourceUnreachable {
  const line =
    stderr
      .trim()
      .split("\n")
      .filter((l) => l.startsWith("ERROR:"))
      .at(-1) ??
    stderr.trim().split("\n").at(-1) ??
    "";
  return FEED_DOWN_ERRORS.some((p) => p.test(line))
    ? new FeedDown(`yt-dlp: ${line}`)
    : new SourceUnreachable(`yt-dlp: ${line}`);
}

export function cliTransport(opts: {
  ytDlp: string;
  family: Family;
  env?: Record<string, string | undefined>;
}): YouTubeTransport {
  return {
    async resolve(video, client) {
      let r;
      try {
        r = await runTool(
          [
            opts.ytDlp,
            "--ignore-config",
            `-${opts.family}`,
            ...["--no-warnings", "--socket-timeout", "20", "--extractor-args", `youtube:player_client=${client}`, "-J"],
            `https://www.youtube.com/watch?v=${video}`,
          ],
          { timeoutMs: 120_000, ...(opts.env ? { env: opts.env } : {}) },
        );
      } catch (e) {
        if (e instanceof ToolFailure) throw new SourceUnreachable(e.message);
        throw e;
      }
      if (r.code !== 0) throw classifyYtDlpError(r.stderr);
      let info: { live_status?: string; formats?: YtFormat[] };
      try {
        info = JSON.parse(new TextDecoder().decode(r.stdout));
      } catch {
        throw new SourceUnreachable(`yt-dlp printed no JSON: ${r.stderr.trim().split("\n").at(-1)}`);
      }
      return { liveStatus: info.live_status ?? null, formats: info.formats ?? [] };
    },
    async get(url, headers) {
      let r;
      try {
        r = await runTool(
          [
            "curl",
            "-q", // first: ignore any .curlrc
            `-${opts.family}`,
            ...["-sS", "-L", "--max-redirs", "5", "--proto", "=https", "--proto-redir", "=https"],
            ...["--connect-timeout", "15", "--max-time", "60", "-w", "%{stderr}%{http_code}"],
            ...Object.entries(headers).flatMap(([k, v]) => ["-H", `${k}: ${v}`]),
            url,
          ],
          { timeoutMs: 90_000 },
        );
      } catch (e) {
        if (e instanceof ToolFailure) throw new SourceUnreachable(e.message);
        throw e;
      }
      if (r.code !== 0) throw new SourceUnreachable(`curl exit ${r.code}: ${r.stderr.trim()}`);
      return { status: Number(r.stderr.trim().slice(-3)), body: r.stdout };
    },
    sleep: (ms) => Bun.sleep(ms),
  };
}
