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
// Classification (errors.ts) is about the window, not about now. Only the feed's own timestamps make a failed
// Reading: a broadcast that had not started by the window's end or had ended before its start, an ENDLIST before the
// window's end, a hole in the playlist's timeline over the window, or footage below every client's DVR head. A status
// that only describes the present (private, removed, ended, not live, no such rendition) is SourceUnreachable, as is
// anything this machine could not find out, and a playlist that covers the window but may not time it
// (time-guard.ts). A positive status needs a positive answer from every client.

import { formatSource, type SourceLocator, type Spec, type TrackingRange } from "@parallax/core";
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
import { framesIn, validateSegment, type FetchedSegment } from "./segment";
import type { SourceTools } from "./toolchain";
import { guardIssue } from "./time-guard";
import { iso, selectWindow, type SegmentInfo, type Selection } from "./window";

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

/** What one client's resolution says about the video (yt-dlp's info JSON). */
export type Resolution = {
  /** yt-dlp's live_status: is_live, is_upcoming, was_live, post_live, not_live, or null (unknown). */
  liveStatus: string | null;
  /** release_timestamp: the broadcast's actual (or, when upcoming, scheduled) start, epoch ms. */
  startMs: number | null;
  /** duration of an ended broadcast, ms. */
  durationMs: number | null;
  formats: YtFormat[];
};

/**
 * A resolution that failed with one of YouTube's own statements about the video, recognised exactly
 * (classifyYtDlpError). `notStarted` statements (upcoming live, premiere) say the broadcast has not begun.
 */
export class YouTubeStatement extends Error {
  override name = "YouTubeStatement";
  constructor(
    readonly statement: Statement,
    message: string,
  ) {
    super(message);
  }
}

export type HttpResponse = { status: number; body: Uint8Array };

/** How the source reaches YouTube. The defaults are yt-dlp and curl; tests substitute fakes. */
export type YouTubeTransport = {
  /** Throws YouTubeStatement for a recognised statement, SourceUnreachable for anything else. */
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
  /** Wall clock, epoch ms. */
  now?: () => number;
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
  /** The listed segments that a PDT anchor places in time, ascending. */
  timed: SegmentInfo[];
  /** The planned window as this snapshot selects it, and why the snapshot may not time it (time-guard.ts), or null. */
  sel: Selection;
  issue: string | null;
  bySq: Map<number, PlaylistSegment>;
};

/** One client's answer. `lacks` and `down` are positive evidence about the window; `unreachable` is not. */
type Verdict = { kind: "down" | "lacks" | "unreachable"; why: string };

export class YouTubeSource implements SegmentSource {
  readonly description: string;
  private readonly clients: readonly string[];
  private readonly attempts: number;
  private readonly t: YouTubeTransport;
  private readonly log: (line: string) => void;
  private readonly now: () => number;
  /** Per client, the latest resolution. */
  private readonly sessions = new Map<string, Session>();
  /** Every sq of the window as a snapshot that may time it times it, and the client that timed it first (agree). */
  private readonly known = new Map<number, { pdtMs: number; durMs: number; client: string }>();
  /** The client whose playlist the window was planned from; fetches start there. */
  private primary = 0;
  /** The window being read (set by plan). */
  private range: TrackingRange | null = null;
  /** The segments plan() committed to, once it has. */
  private planned: SegmentInfo[] | null = null;

  constructor(
    readonly locator: SourceLocator,
    readonly rung: Rung,
    opts: YouTubeOptions,
  ) {
    this.clients = opts.clients ?? DEFAULT_CLIENTS;
    this.attempts = opts.attempts ?? 5;
    this.t = opts.transport;
    this.log = opts.log ?? (() => {});
    this.now = opts.now ?? Date.now;
    this.description = `${formatSource(locator)} ${rung.width}x${rung.height}@${rung.fps} ${rung.codec}`;
  }

  /**
   * The segments covering `range` from the first client whose playlist covers it and may time it (time-guard.ts);
   * one that may not is no evidence about the window (unreachable).
   */
  async plan(range: TrackingRange): Promise<SegmentInfo[]> {
    this.range = range;
    this.planned = null;
    const verdicts: Verdict[] = [];
    for (const [i, client] of this.clients.entries()) {
      const s = await this.session(client, true);
      if ("kind" in s) {
        verdicts.push(s);
        continue;
      }
      const { sel, issue } = s;
      if (sel.ok) {
        if (issue !== null) {
          const v = unreachable(s, `cannot time the window: ${issue}`);
          this.log(v.why);
          verdicts.push(v);
          continue;
        }
        this.primary = i;
        this.log(`planning from ${client} itag ${s.itag}`);
        this.planned = sel.segments;
        return sel.segments;
      }
      const v = this.shortfall(s, sel.shortfall, sel.gap, sel.reason);
      this.log(v.why);
      verdicts.push(v);
    }
    throw conclude(this.locator.id, verdicts);
  }

  /** Fetch by sq from the planning client, then the others. */
  async fetch(segment: SegmentInfo): Promise<FetchedSegment> {
    const order = [...this.clients.slice(this.primary), ...this.clients.slice(0, this.primary)];
    const verdicts: Verdict[] = [];
    for (const client of order) {
      const o = await this.fetchFrom(client, segment);
      if ("bytes" in o) return { ...segment, bytes: o.bytes, payloadHash: o.payloadHash };
      this.log(`sq ${segment.sq}: ${client}: ${o.why}`);
      verdicts.push(o);
    }
    throw conclude(`sq ${segment.sq}`, verdicts);
  }

  /** Why a client's timed index cannot provide the range, as evidence (or not) about the window. */
  private shortfall(
    s: Session,
    shortfall: "broken" | "startsLate" | "endsEarly",
    gap: "sq" | "time" | undefined,
    reason: string,
  ): Verdict {
    const range = this.range!;
    const { firstSq, lastSq, ended } = s.playlist;
    switch (shortfall) {
      case "broken":
        // Consecutive sq whose PDTs leave a hole over the window: the feed's own timeline. Absent sq are untimed
        // segments here, which prove nothing.
        return gap === "time"
          ? { kind: "down", why: `${s.client}: ${reason}` }
          : unreachable(s, `untimed segments: ${reason}`);
      case "startsLate": {
        const head = s.timed[0];
        if (head === undefined || head.sq !== firstSq)
          return unreachable(s, `untimed segments at the DVR head: ${reason}`);
        return { kind: "lacks", why: `${s.client}: below its DVR head (sq ${firstSq}): ${reason}` };
      }
      case "endsEarly": {
        const last = s.timed.at(-1);
        if (last === undefined || last.sq !== lastSq)
          return unreachable(s, `untimed segments at the live edge: ${reason}`);
        if (ended)
          return {
            kind: "down",
            why: `${s.client}: the stream ended (ENDLIST) at ${iso(last.pdtMs + last.durMs)}: ${reason}`,
          };
        const edge = last.pdtMs + last.durMs;
        // The edge advances in real time: ready about (range end − edge) from now, plus one segment to complete.
        throw new WindowNotReady(
          `${s.client}: live edge ${iso(edge)}, the window needs ${iso(range.endMs)}`,
          this.now() + (range.endMs - edge) + last.durMs,
        );
      }
    }
  }

  private async fetchFrom(
    client: string,
    segment: SegmentInfo,
  ): Promise<{ bytes: Uint8Array; payloadHash: Uint8Array } | Verdict> {
    const problems: string[] = [];
    let fresh = false; // resolved during this fetch, so its playlist is current
    for (let attempt = 1; attempt <= this.attempts; attempt++) {
      let s = this.sessions.get(client);
      if (!s) {
        const r = await this.session(client, true);
        if ("kind" in r) return r;
        [s, fresh] = [r, true];
      }
      const listed = s.bySq.get(segment.sq);
      if (!listed) {
        if (!fresh) {
          const r = await this.session(client, true); // an older playlist may simply predate the segment
          if ("kind" in r) return r;
          fresh = true;
          continue;
        }
        return this.unlisted(s, segment.sq);
      }
      let res: HttpResponse;
      try {
        res = await this.t.get(listed.uri, s.headers);
      } catch (e) {
        if (!(e instanceof SourceUnreachable)) throw e;
        problems.push(e.message);
        await this.t.sleep(backoff(attempt));
        continue;
      }
      if (res.status === 200) {
        try {
          return { bytes: res.body, payloadHash: validateSegment(res.body, segment, this.rung) };
        } catch (e) {
          if (e instanceof WrongRung) return { kind: "lacks", why: `${client}: ${e.message}` };
          if (!(e instanceof SegmentDefect)) throw e;
          problems.push(e.message);
        }
      } else if (res.status === 403 || res.status === 404 || res.status === 410) {
        // 403: the signed URL was revoked. 404/410: the segment may have left the DVR window, or the URL went
        // stale. A fresh playlist tells which: below its head is aged out; still listed means try again.
        problems.push(`HTTP ${res.status}`);
        const r = await this.session(client, true);
        if ("kind" in r) return r;
        fresh = true;
        if (!r.bySq.has(segment.sq)) return this.unlisted(r, segment.sq);
        if (res.status === 403) continue;
      } else problems.push(`HTTP ${res.status}`);
      await this.t.sleep(backoff(attempt));
    }
    return { kind: "unreachable", why: `${client}: ${problems.join(", ")}` };
  }

  /** A planned sq absent from a fresh playlist: aged out below the DVR head, or something this machine can't explain. */
  private unlisted(s: Session, sq: number): Verdict {
    const { firstSq, lastSq } = s.playlist;
    if (firstSq !== null && sq < firstSq)
      return { kind: "lacks", why: `${s.client}: sq ${sq} is below its DVR head (sq ${firstSq})` };
    return unreachable(s, `sq ${sq} is not in its current playlist (sq ${firstSq}..${lastSq})`);
  }

  /** The client's session, resolving it if asked; a Verdict when resolution says something else. */
  private async session(client: string, resolve: boolean): Promise<Session | Verdict> {
    const existing = this.sessions.get(client);
    if (existing && !resolve) return existing;
    try {
      return await this.resolve(client);
    } catch (e) {
      if (e instanceof FeedDown) return { kind: "down", why: e.message };
      if (e instanceof SourceUnreachable) return { kind: "unreachable", why: e.message };
      throw e;
    }
  }

  /** Resolve the client's rendition for the rung and load its playlist. */
  private async resolve(client: string): Promise<Session> {
    const range = this.range;
    if (!range) throw new Error("plan() before fetch()");
    let r: Resolution;
    try {
      r = await this.t.resolve(this.locator.id, client);
    } catch (e) {
      if (e instanceof YouTubeStatement) throw this.statementVerdict(client, e);
      throw e;
    }
    this.checkTimeline(client, r, range);
    const f = renditionsFor(r.formats, this.rung)[0];
    if (!f?.url) throw new SourceUnreachable(`${client}: no HLS format carries ${this.description} now`);
    const res = await this.t.get(f.url, f.http_headers ?? {});
    if (res.status !== 200) throw new SourceUnreachable(`${client}: playlist: HTTP ${res.status}`);
    let playlist: MediaPlaylist;
    try {
      playlist = parseMediaPlaylist(new TextDecoder().decode(res.body), f.url, this.rung.fps);
    } catch (e) {
      if (e instanceof PlaylistError) throw new SourceUnreachable(`${client} itag ${f.format_id}: ${e.message}`);
      throw e;
    }
    const timed: SegmentInfo[] = [];
    for (const p of playlist.segments) {
      if (p.pdtMs === null) continue;
      const prev = timed.at(-1);
      // A later segment timed at or before an earlier one: the playlist's anchors contradict each other.
      if (prev && p.pdtMs <= prev.pdtMs)
        throw new SourceUnreachable(
          `${client}: sq ${p.sq} is timed ${iso(p.pdtMs)}, not after sq ${prev.sq} (${iso(prev.pdtMs)})`,
        );
      timed.push({ sq: p.sq, pdtMs: p.pdtMs, durMs: p.durMs });
    }
    // The window as this snapshot selects it, and why it may not time it: planning and agree() use this one snapshot.
    const sel = selectWindow(timed, range);
    const issue = sel.ok
      ? guardIssue(playlist, sel.segments[0]!.sq, sel.segments.at(-1)!.sq, this.rung.fps)
      : "it does not hold the window";
    const s: Session = {
      client,
      itag: f.format_id,
      headers: f.http_headers ?? {},
      playlist,
      timed,
      sel,
      issue,
      bySq: new Map(playlist.segments.map((p) => [p.sq, p])),
    };
    if (sel.ok && issue === null) this.agree(s, sel.segments);
    else if (this.planned) this.near(s, this.planned);
    this.sessions.set(client, s);
    return s;
  }

  /**
   * Record the window times of a snapshot that may time it (time-guard.ts), whether resolved to plan or while
   * fetching; any two such snapshots must give every sq the same time, or the feed contradicts itself
   * (FeedInconsistent). Other snapshots are never committed, and one anchored across an odd segment from another may
   * differ from it by 1 ms: they are held to near() instead.
   */
  private agree(s: Session, window: readonly SegmentInfo[]): void {
    for (const p of window) {
      const k = this.known.get(p.sq);
      if (!k) this.known.set(p.sq, { pdtMs: p.pdtMs, durMs: p.durMs, client: s.client });
      else if (k.pdtMs !== p.pdtMs || k.durMs !== p.durMs)
        throw new FeedInconsistent(
          `sq ${p.sq}: ${k.client} places it at ${iso(k.pdtMs)} for ${k.durMs} ms, ${s.client} at ${iso(p.pdtMs)} for ${p.durMs} ms`,
        );
    }
  }

  /**
   * A snapshot that may not time the window still serves its bytes by sq (fetchFrom), so it must list the committed
   * segments as the same footage: the same frames, and a start within 1 ms of the committed one (each is a rounding
   * of one frame time from an anchor itself rounded, so off by at most 0.5 ms: the two differ by at most 1).
   * FeedInconsistent otherwise. What it does not know (an untimed segment, a refused EXTINF) is not compared.
   */
  private near(s: Session, planned: readonly SegmentInfo[]): void {
    for (const p of planned) {
      const q = s.bySq.get(p.sq);
      if (!q) continue;
      const frames = framesIn(p.durMs, this.rung.fps);
      if (q.frames !== null && q.frames !== frames)
        throw new FeedInconsistent(`sq ${p.sq}: planned as ${frames} frames, ${s.client} lists ${q.frames}`);
      if (q.pdtMs !== null && Math.abs(q.pdtMs - p.pdtMs) > 1)
        throw new FeedInconsistent(
          `sq ${p.sq}: planned at ${iso(p.pdtMs)}, ${s.client} places it at ${iso(q.pdtMs)}, more than 1 ms apart`,
        );
    }
  }

  /**
   * What the broadcast's own timestamps say about the window. FeedDown iff they place the window outside the
   * broadcast; a live broadcast that covers it continues to the playlist; anything else is not evidence.
   */
  private checkTimeline(client: string, r: Resolution, range: TrackingRange): void {
    const at = `${client}: YouTube reports ${r.liveStatus ?? "no live status"}`;
    // An upcoming broadcast's time is only a schedule (it may start early): only "not started, and the window is
    // over" is evidence.
    if (r.liveStatus === "is_upcoming") {
      if (this.now() >= range.endMs) throw new FeedDown(`${at}: the broadcast had not started by ${iso(range.endMs)}`);
      throw new WindowNotReady(`${at}; the window has not ended`, range.endMs);
    }
    if (r.startMs !== null && r.startMs >= range.endMs)
      throw new FeedDown(`${at}; the broadcast started ${iso(r.startMs)}, after the window ends ${iso(range.endMs)}`);
    switch (r.liveStatus) {
      case "is_live":
        return;
      default:
        if (r.startMs !== null && r.durationMs !== null && r.startMs + r.durationMs <= range.beginMs)
          throw new FeedDown(
            `${at}; the broadcast ended ${iso(r.startMs + r.durationMs)}, before ${iso(range.beginMs)}`,
          );
        // An ended or archived broadcast may hold the window, but not on the live HLS this engine reads.
        throw new SourceUnreachable(`${at}; nothing about ${iso(range.beginMs)}..${iso(range.endMs)} follows`);
    }
  }

  private statementVerdict(client: string, e: YouTubeStatement): FeedDown | SourceUnreachable | WindowNotReady {
    const range = this.range!;
    if (NOT_STARTED.has(e.statement)) {
      if (this.now() >= range.endMs)
        return new FeedDown(`${client}: ${e.message} (not started, so not live by ${iso(range.endMs)})`);
      return new WindowNotReady(`${client}: ${e.message}`, range.endMs);
    }
    return new SourceUnreachable(`${client}: ${e.message} (true now; says nothing about ${iso(range.beginMs)})`);
  }
}

const unreachable = (s: Session, why: string): Verdict => ({ kind: "unreachable", why: `${s.client}: ${why}` });

/** All clients' verdicts: positive only if every client answered positively; FeedDown over FootageMissing. */
function conclude(what: string, verdicts: readonly Verdict[]): Error {
  const all = `${what}: ${verdicts.map((v) => v.why).join(" | ")}`;
  if (verdicts.some((v) => v.kind === "unreachable")) return new SourceUnreachable(all);
  if (verdicts.some((v) => v.kind === "down")) return new FeedDown(all);
  return new FootageMissing(all);
}

const backoff = (attempt: number) => 500 * 2 ** (attempt - 1);

// ---------------------------------------------------------------------------------------------------------------
// yt-dlp's error texts.
//
// yt-dlp 2026.10.26 (extractor/youtube/_video.py, the `if not formats:` branch) reports an unplayable video as
// `ERROR: [youtube] <id>: <reason>` or `<reason>. <subreason>`, where reason and subreason are YouTube's own
// playability texts, and it rewrites some of them (a login hint after any reason containing "sign in", a captcha
// note, a rate-limit explanation after "This content isn't available, try again later"). Those texts are not in
// yt-dlp's source; the ones below are YouTube's published wordings. A message is recognised only if it is exactly
// one of them; everything else, including any "Video unavailable" with an unknown or missing subreason, is
// SourceUnreachable.

export type Statement = "upcoming" | "premiere" | "private" | "removed" | "terminated" | "copyright";
const NOT_STARTED: ReadonlySet<Statement> = new Set(["upcoming", "premiere"]);

const STATEMENTS: readonly [Statement, RegExp][] = [
  ["upcoming", /^This live event will begin in (?:a few moments|\d+ (?:minutes?|hours?|days?))\.$/],
  ["premiere", /^Premieres in \d+ (?:minutes?|hours?|days?)$/],
  // yt-dlp appends its login hint to any reason containing "sign in" (_video.py, _base.py _youtube_login_hint).
  [
    "private",
    /^Private video\. Sign in if you've been granted access to this video\. Use --cookies-from-browser or --cookies for the authentication\. See {2}https:\/\/github\.com\/yt-dlp\/yt-dlp\/wiki\/FAQ#how-do-i-pass-cookies-to-yt-dlp {2}for how to manually pass cookies\. Also see {2}https:\/\/github\.com\/yt-dlp\/yt-dlp\/wiki\/Extractors#exporting-youtube-cookies {2}for tips on effectively exporting YouTube cookies$/,
  ],
  ["removed", /^Video unavailable\. This video has been removed by the uploader$/],
  [
    "terminated",
    /^Video unavailable\. This video is no longer available because the YouTube account associated with this video has been terminated\.$/,
  ],
  ["copyright", /^Video unavailable\. This video is no longer available due to a copyright claim by [^.]+\.$/],
];

/** A recognised statement (YouTubeStatement), or SourceUnreachable for any other yt-dlp failure. */
export function classifyYtDlpError(stderr: string, video: string): YouTubeStatement | SourceUnreachable {
  const prefix = `ERROR: [youtube] ${video}: `;
  const errors = stderr.split("\n").filter((l) => l.startsWith("ERROR:"));
  const last = errors.at(-1) ?? stderr.trim().split("\n").at(-1) ?? "";
  if (errors.length === 1 && last.startsWith(prefix)) {
    const reason = last.slice(prefix.length);
    for (const [statement, pattern] of STATEMENTS)
      if (pattern.test(reason)) return new YouTubeStatement(statement, `yt-dlp: ${reason}`);
  }
  return new SourceUnreachable(`yt-dlp: ${last}`);
}

// ---------------------------------------------------------------------------------------------------------------
// The real transport: the pinned yt-dlp (with the pinned deno) for resolution, curl for HTTP, both over one address
// family, both ignoring user configuration and plugins, both with deadlines.

export function cliTransport(opts: {
  tools: SourceTools;
  family: Family;
  env?: Record<string, string | undefined>;
}): YouTubeTransport {
  return {
    async resolve(video, client) {
      let r;
      try {
        r = await runTool(
          [
            opts.tools.ytDlp,
            ...["--ignore-config", "--no-plugin-dirs", "--no-js-runtimes", "--js-runtimes", `deno:${opts.tools.deno}`],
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
      if (r.code !== 0) throw classifyYtDlpError(r.stderr, video);
      let info: { live_status?: unknown; release_timestamp?: unknown; duration?: unknown; formats?: YtFormat[] };
      try {
        info = JSON.parse(new TextDecoder().decode(r.stdout));
      } catch {
        throw new SourceUnreachable(`yt-dlp printed no JSON: ${r.stderr.trim().split("\n").at(-1)}`);
      }
      const seconds = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? Math.round(v * 1000) : null);
      return {
        liveStatus: typeof info.live_status === "string" ? info.live_status : null,
        startMs: seconds(info.release_timestamp),
        durationMs: seconds(info.duration),
        formats: info.formats ?? [],
      };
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
