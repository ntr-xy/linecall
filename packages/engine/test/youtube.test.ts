// YouTubeSource against a scripted transport serving real YouTube live playlists (test/fixtures: captured itag 232
// and 95 playlists of the Tokyo feed with their URIs neutralised; one PDT at the top, EXTINF 5.0, 720 and 2880
// segments). Every failure is checked against the classification in errors.ts.

import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FeedDown, FeedInconsistent, FootageMissing, SourceUnreachable, WindowNotReady } from "../src/errors";
import { parseMediaPlaylist } from "../src/hls";
import {
  classifyYtDlpError,
  renditionsFor,
  YouTubeSource,
  YouTubeStatement,
  type HttpResponse,
  type Resolution,
  type YouTubeTransport,
  type YtFormat,
} from "../src/youtube";

const FIXTURES = join(import.meta.dir, "fixtures");
const PLAYLIST = {
  default: await Bun.file(join(FIXTURES, "youtube-itag232.m3u8")).text(),
  android_vr: await Bun.file(join(FIXTURES, "youtube-itag95.m3u8")).text(),
};
// Real playlists of 2026-12-06 with an odd segment (sanitised: URIs replaced by seg/<sq>.ts, trimmed after sq 4662520).
const ODD_PLAYLISTS = {
  default: await Bun.file(join(FIXTURES, "youtube-odd-itag232.m3u8")).text(),
  android_vr: await Bun.file(join(FIXTURES, "youtube-odd-itag95.m3u8")).text(),
};
// Both playlists: sq 4615898 (232's DVR head) starts at 2026-12-04T04:06:24.438Z; every segment is 5 s.
const SQ0 = 4615898;
const T0 = Date.parse("2026-12-04T04:06:24.438Z");
const HEAD = { default: 4615898, android_vr: 4613726 };
const EDGE = { default: 4616617, android_vr: 4616605 };
const at = (sq: number) => T0 + 5000 * (sq - SQ0);
/** The tracking range from the start of sq `from` to the start of sq `to`. */
const range = (from: number, to: number) => ({ beginMs: at(from), endMs: at(to) });
const seg = (sq: number) => ({ sq, pdtMs: at(sq), durMs: 5000 });

// A real whole segment (vectors/mpegts: Boston sq 4849211, 720p30 avc1.4d401f) is 2 s long. Fetch tests serve it
// from the same playlists with every EXTINF set to 2.0, so its 60 access units match.
const SEGMENT = await Bun.file(
  join(import.meta.dir, "../../../vectors/mpegts/boston-4849211-itag95-whole.mpegts"),
).bytes();
/** The same segment with its SPS level patched (avc1.4d401f -> avc1.4d4028): well-formed, another encode. */
const OTHER_RUNG = (() => {
  const b = SEGMENT.slice();
  const i = b.findIndex((x, k) => x === 0x67 && b[k + 1] === 0x4d && b[k + 2] === 0x40 && b[k + 3] === 0x1f);
  b[i + 3] = 0x28;
  return b;
})();
const at2 = (sq: number) => T0 + 2000 * (sq - SQ0);
const range2 = (from: number, to: number) => ({ beginMs: at2(from), endMs: at2(to) });
const seg2 = (sq: number) => ({ sq, pdtMs: at2(sq), durMs: 2000 });

const RUNG = { width: 1280, height: 720, fps: 30, codec: "avc1.4d401f" };
const fmt = (id: string, client: string, extra: Partial<YtFormat> = {}): YtFormat => ({
  format_id: id,
  protocol: "m3u8_native",
  width: 1280,
  height: 720,
  fps: 30,
  vcodec: "avc1.4D401F",
  acodec: id === "95" ? "mp4a.40.2" : "none",
  url: `https://manifest.invalid/${client}/index.m3u8`,
  http_headers: { "User-Agent": client },
  ...extra,
});

type ClientScript = {
  /** Resolution: an error to throw, or fields over the default (is_live since 2024, the client's rendition). */
  resolve?: Error | Partial<Resolution>;
  /** Edit the playlist text (per resolution generation). */
  playlist?: (text: string, gen: number) => string | HttpResponse;
  /** Segment GETs (default: the 2 s segment, 200). */
  get?: (gen: number, sq: number, call: number) => HttpResponse | Error;
};

/**
 * The client's real playlist, URIs tagged with the resolution generation, optionally with 2 s segments. With 2 s
 * segments both clients serve android_vr's 2880-segment listing: 720 of them would be 24 min deep, under the 50 min an
 * anchor must be (time-guard.ts), where the real 5 s listing is 60 min.
 */
const served = (client: "default" | "android_vr", gen: number, twoSeconds: boolean, playlists = PLAYLIST) => {
  let text = playlists[twoSeconds ? "android_vr" : client].replaceAll(
    "https://cdn.invalid/videoplayback/",
    `https://cdn.invalid/${client}/g${gen}/`,
  );
  if (twoSeconds)
    text = text
      .replaceAll("#EXTINF:5.0,", "#EXTINF:2.0,")
      .replace(
        /#EXT-X-PROGRAM-DATE-TIME:.*/,
        `#EXT-X-PROGRAM-DATE-TIME:${new Date(at2(HEAD.android_vr)).toISOString()}`,
      );
  return text;
};

function harness(
  script: Partial<Record<"default" | "android_vr", ClientScript>>,
  opts: { twoSeconds?: boolean; now?: number; playlists?: typeof PLAYLIST; clients?: string[] } = {},
) {
  const log: string[] = [];
  const gens: Record<string, number> = {};
  const calls = new Map<string, number>();
  let sleeps = 0;
  const t: YouTubeTransport = {
    async resolve(_video, client) {
      log.push(`resolve ${client}`);
      const c = script[client as "default"];
      if (!c) throw new SourceUnreachable(`${client}: not scripted`);
      if (c.resolve instanceof Error) throw c.resolve;
      gens[client] = (gens[client] ?? 0) + 1;
      return {
        liveStatus: "is_live",
        startMs: Date.parse("2024-05-10T02:40:10Z"),
        durationMs: null,
        formats: [client === "default" ? fmt("232", client) : fmt("95", client)],
        ...c.resolve,
      };
    },
    async get(url) {
      const m = url.match(/^https:\/\/manifest\.invalid\/(\w+)\//);
      if (m) {
        const client = m[1] as "default" | "android_vr";
        const text = served(client, gens[client]!, opts.twoSeconds ?? false, opts.playlists);
        const edited = script[client]!.playlist?.(text, gens[client]!) ?? text;
        return typeof edited === "string" ? { status: 200, body: new TextEncoder().encode(edited) } : edited;
      }
      const [, client, gen, sq] = url.match(/^https:\/\/cdn\.invalid\/(\w+)\/g(\d+)\/itag\/\d+\/sq\/(\d+)\//)!;
      const call = (calls.get(url) ?? 0) + 1;
      calls.set(url, call);
      log.push(`get ${client} g${gen} sq ${sq}`);
      const r = script[client as "default"]!.get?.(Number(gen), Number(sq), call) ?? { status: 200, body: SEGMENT };
      if (r instanceof Error) throw r;
      return r;
    },
    sleep: async () => {
      sleeps++;
    },
  };
  const now = opts.now ?? at(EDGE.default + 2);
  const src = new YouTubeSource({ platform: "youtube", id: "ErHJBXTmm2Q" }, RUNG, {
    transport: t,
    now: () => now,
    ...(opts.clients ? { clients: opts.clients } : {}),
  });
  return { src, log, sleeps: () => sleeps };
}

/** Drop playlist segments whose sq is below `head` (a shorter DVR window); segments are `segMs` long. */
const dvrFrom = (head: number, segMs: number) => (text: string) => {
  const lines = text.split("\n");
  const out: string[] = [];
  let first: number | null = null;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    const sq = Number(lines[i + 1]?.match(/\/sq\/(\d+)\//)?.[1] ?? NaN);
    if (l.startsWith("#EXTINF") && sq < head) {
      i++;
      continue;
    }
    if (l.startsWith("#EXTINF") && first === null) first = sq;
    out.push(l);
  }
  const skipped = (first ?? head) - Number(text.match(/#EXT-X-MEDIA-SEQUENCE:(\d+)/)![1]);
  return out
    .join("\n")
    .replace(/#EXT-X-MEDIA-SEQUENCE:\d+/, `#EXT-X-MEDIA-SEQUENCE:${first}`)
    .replace(
      /#EXT-X-PROGRAM-DATE-TIME:(.*)/,
      (_, t: string) => `#EXT-X-PROGRAM-DATE-TIME:${new Date(Date.parse(t) + segMs * skipped).toISOString()}`,
    );
};
/** Set sq's #EXTINF. */
const extinf = (sq: number, value: string) => (text: string) =>
  text.replace(new RegExp(`#EXTINF:5\\.0,\\n(https://[^\\n]*/sq/${sq}/)`), `#EXTINF:${value},\n$1`);
/** Insert lines before sq's #EXTINF. */
const before =
  (sq: number, ...tags: string[]) =>
  (text: string) =>
    text.replace(new RegExp(`#EXTINF:5\\.0,\\n(https://[^\\n]*/sq/${sq}/)`), `${tags.join("\n")}\n#EXTINF:5.0,\n$1`);

test("rendition: the HLS format carrying exactly the rung, video-only first", () => {
  const formats = [
    fmt("231", "d", { width: 854, height: 480 }),
    fmt("95", "d"),
    fmt("232", "d"),
    fmt("300", "d", { fps: 60 }),
    fmt("999", "d", { protocol: "https" }),
  ];
  expect(renditionsFor(formats, RUNG).map((f) => f.format_id)).toEqual(["232", "95"]);
});

describe("plan on real playlists", () => {
  test("from the default client's 1 h DVR when it covers the window", async () => {
    const { src, log } = harness({ default: {}, android_vr: {} });
    const planned = await src.plan(range(4616500, 4616514));
    expect(planned).toEqual(Array.from({ length: 14 }, (_, i) => seg(4616500 + i)));
    expect(log).toEqual(["resolve default"]);
  });

  test("android_vr when default cannot be resolved", async () => {
    const { src, log } = harness({ default: { resolve: new SourceUnreachable("HTTP 429") }, android_vr: {} });
    expect(await src.plan(range(4616500, 4616514))).toEqual(Array.from({ length: 14 }, (_, i) => seg(4616500 + i)));
    expect(log).toEqual(["resolve default", "resolve android_vr"]);
  });

  test("below every client's DVR head is missing_segments", async () => {
    const { src } = harness({ default: {}, android_vr: {} });
    await expect(src.plan(range(4613000, 4613014))).rejects.toThrow(FootageMissing);
  });

  test("past the live edge is not ready, with a retry time in the future", async () => {
    // The playlist's edge trails the wall clock: the window's end is already past by the clock, not by the edge.
    const now = at(EDGE.default + 20);
    const { src } = harness({ default: {}, android_vr: {} }, { now });
    const err = await src.plan(range(EDGE.default - 5, EDGE.default + 9)).catch((e) => e);
    expect(err).toBeInstanceOf(WindowNotReady);
    expect(err.retryAfterMs).toBeGreaterThan(now);
  });

  test("an ENDLIST before the window ends is feed_down on every client", async () => {
    const ended = (t: string) => `${t}\n#EXT-X-ENDLIST`;
    const { src } = harness({ default: { playlist: ended }, android_vr: { playlist: ended } });
    await expect(src.plan(range(EDGE.default - 5, EDGE.default + 9))).rejects.toThrow(/stream ended/);
  });

  test("a hole in the feed's own timeline over the window is feed_down; one before it is not", async () => {
    const hole = before(
      4616505,
      "#EXT-X-DISCONTINUITY",
      `#EXT-X-PROGRAM-DATE-TIME:${new Date(at(4616505) + 3000).toISOString()}`,
    );
    const { src } = harness({ default: { playlist: hole }, android_vr: { playlist: hole } });
    await expect(src.plan(range(4616500, 4616514))).rejects.toThrow(FeedDown);
    // After it, the window is timed from the new anchor although it is only 9.4 min deep: the playlist marks it as a
    // timeline's start (DISCONTINUITY and PDT on one segment), which needs no depth (time-guard.ts rule 2).
    const after = { beginMs: at(4616520) + 3000, endMs: at(4616530) + 3000 };
    const earlier = harness({ default: { playlist: hole }, android_vr: { playlist: hole } });
    const planned = await earlier.src.plan(after);
    expect(planned.map((s) => s.sq)).toEqual(Array.from({ length: 10 }, (_, i) => 4616520 + i));
    expect(planned[0]!.pdtMs).toBe(at(4616520) + 3000);
    // The same PDT without its DISCONTINUITY is an ordinary anchor, 9.4 min deep: no client may time the window.
    const unmarked = before(4616505, `#EXT-X-PROGRAM-DATE-TIME:${new Date(at(4616505) + 3000).toISOString()}`);
    const plain = harness({ default: { playlist: unmarked }, android_vr: { playlist: unmarked } });
    await expect(plain.src.plan(after)).rejects.toThrow(
      /default: cannot time the window: its anchor \(sq 4616505\) is 9\.4 min before the live edge, less than 50 min/,
    );
  });

  test("segments after an unanchored discontinuity are untimed: no conclusion over them", async () => {
    const untimed = before(4616505, "#EXT-X-DISCONTINUITY");
    const { src } = harness({ default: { playlist: untimed }, android_vr: { playlist: untimed } });
    await expect(src.plan(range(4616500, 4616514))).rejects.toThrow(SourceUnreachable);
    // Re-anchored a few segments later: the untimed ones in between are a gap in sq, not a hole in time.
    const reanchored = (t: string) =>
      before(4616510, `#EXT-X-PROGRAM-DATE-TIME:${new Date(at(4616510)).toISOString()}`)(untimed(t));
    const mid = harness({ default: { playlist: reanchored }, android_vr: { playlist: reanchored } });
    await expect(mid.src.plan(range(4616500, 4616514))).rejects.toThrow(SourceUnreachable);
    // The timed part before it still plans: the segments after it have known lengths, so the live edge is measured.
    const ok = harness({ default: { playlist: untimed }, android_vr: { playlist: untimed } });
    expect((await ok.src.plan(range(4616490, 4616504))).length).toBe(14);
  });

  test("anchors that run backwards are unreachable, not a crash", async () => {
    const back = before(
      4616505,
      "#EXT-X-DISCONTINUITY",
      `#EXT-X-PROGRAM-DATE-TIME:${new Date(at(4616500)).toISOString()}`,
    );
    const { src } = harness({ default: { playlist: back }, android_vr: { playlist: back } });
    await expect(src.plan(range(4616500, 4616514))).rejects.toThrow(/not after sq/);
  });

  test("a body that is not a playlist is unreachable, not feed_down", async () => {
    const junk = () => ({ status: 200, body: new Uint8Array() });
    await expect(
      harness({ default: { playlist: junk }, android_vr: { playlist: junk } }).src.plan(range(4616500, 4616514)),
    ).rejects.toThrow(SourceUnreachable);
    const html = () => "<html>Sorry</html>";
    await expect(
      harness({ default: { playlist: html }, android_vr: { playlist: html } }).src.plan(range(4616500, 4616514)),
    ).rejects.toThrow(SourceUnreachable);
  });

  test("two snapshots that may time the window must give it the same times, start and duration", async () => {
    // Planned from default; default serves another rung, so android_vr is resolved to fetch, and it may time the
    // window too (time-guard.ts): its times are compared with the plan's.
    const shifted = (t: string) =>
      t.replace(
        /#EXT-X-PROGRAM-DATE-TIME:(.*)/,
        (_, x: string) => `#EXT-X-PROGRAM-DATE-TIME:${new Date(Date.parse(x) + 1).toISOString()}`,
      );
    const otherRung = () => ({ status: 200, body: OTHER_RUNG });
    const read = async (playlist: (t: string) => string) => {
      const { src } = harness({ default: { get: otherRung }, android_vr: { playlist } });
      await src.plan(range(4616500, 4616514));
      return src.fetch(seg(4616500));
    };
    await expect(read(shifted)).rejects.toThrow(FeedInconsistent);
    // The window's last segment 151 frames long on android_vr: same starts, another duration.
    await expect(read(extinf(4616513, "5.033333"))).rejects.toThrow(
      /sq 4616513: default places it at .* for 5000 ms, android_vr at .* for 5033 ms/,
    );
  });
});

describe("the time guard (time-guard.ts) on real playlists", () => {
  const both = (edit: (t: string) => string, opts: { clients?: string[] } = {}) =>
    harness({ default: { playlist: edit }, android_vr: { playlist: edit } }, opts);

  test("a window ending more than 10 min before the live edge: no client may time it", async () => {
    await expect(both((t) => t).src.plan(range(4616300, 4616314))).rejects.toThrow(
      /default: cannot time the window: the window ends 25\.3 min before the live edge, more than 10 min/,
    );
  });

  test("default 40 min deep may not time it; android_vr, 4 h deep, does", async () => {
    const { src, log } = harness({ default: { playlist: dvrFrom(4616138, 5000) }, android_vr: {} });
    expect(await src.plan(range(4616500, 4616514))).toEqual(Array.from({ length: 14 }, (_, i) => seg(4616500 + i)));
    expect(log).toEqual(["resolve default", "resolve android_vr"]);
  });

  test("an odd segment inside the window needs nothing", async () => {
    const { src, log } = both(extinf(4616505, "5.066666"));
    const planned = await src.plan(range(4616500, 4616514));
    expect(planned.map((s) => s.sq)).toEqual(Array.from({ length: 14 }, (_, i) => 4616500 + i));
    expect(planned[5]).toEqual({ sq: 4616505, pdtMs: at(4616505), durMs: 5067 });
    expect(log).toEqual(["resolve default"]);
  });

  test("an odd segment 35 to 60 min old, between every anchor and the window: neither client may time it", async () => {
    await expect(both(extinf(4616078, "5.066666")).src.plan(range(4616500, 4616514))).rejects.toThrow(
      /default: cannot time the window: odd segment sq 4616078 \(152 frames\) before the window started 45\.0 min before the live edge, not under 35 min .*android_vr: cannot time the window: odd segment sq 4616078/,
    );
  });

  test("an untimed segment, then a recent anchor, before the window: no client may time it", async () => {
    const edit = (t: string) =>
      before(4616210, `#EXT-X-PROGRAM-DATE-TIME:${new Date(at(4616210)).toISOString()}`)(extinf(4616200, "2.067")(t));
    await expect(both(edit).src.plan(range(4616500, 4616514))).rejects.toThrow(
      /its anchor \(sq 4616210\) is 34\.0 min before the live edge, less than 50 min/,
    );
  });
});

describe("an odd segment (real playlists of 2026-12-06, test/hls-window.test.ts)", () => {
  // android_vr (4 h DVR, sq 4660320..4663199) holds sq 4662165 at 5.066666 s (152 frames), 86 min before its live edge;
  // default (1 h DVR, sq 4662479..4663198) starts after it. Every other segment is 5 s.
  const odd = (opts: { clients?: string[]; playlists?: typeof PLAYLIST } = {}) =>
    harness(
      { default: {}, android_vr: {} },
      { now: Date.parse("2026-12-06T21:50:00Z"), playlists: ODD_PLAYLISTS, ...opts },
    );
  /** Each client's sq → start in `text`, as its own parse gives it. */
  const startsIn = (text: string) =>
    new Map(parseMediaPlaylist(text, "https://x.invalid/", 30).segments.map((s) => [s.sq, s.pdtMs!]));

  test("android_vr, its anchor before the old odd segment, may not time a live window; default, after it, does", async () => {
    const web = startsIn(ODD_PLAYLISTS.default);
    const { src, log } = odd({ clients: ["android_vr", "default"] });
    const planned = await src.plan({ beginMs: web.get(4663100)!, endMs: web.get(4663114)! });
    expect(planned.map((s) => [s.sq, s.pdtMs])).toEqual(
      Array.from({ length: 14 }, (_, i) => [4663100 + i, web.get(4663100 + i)!]),
    );
    expect(log).toEqual(["resolve android_vr", "resolve default"]);
  });

  test("an old odd segment and a young one: default (anchored between them) times the window, android_vr may not", async () => {
    // A second odd segment, 5.133333 s (154 frames), 20 min before default's live edge, in both listings.
    const young = (t: string) => t.replace("#EXTINF:5.0,\nseg/4662959.ts", "#EXTINF:5.133333,\nseg/4662959.ts");
    const playlists = { default: young(ODD_PLAYLISTS.default), android_vr: young(ODD_PLAYLISTS.android_vr) };
    expect(playlists.default).not.toBe(ODD_PLAYLISTS.default);
    const web = startsIn(playlists.default);
    const { src, log } = odd({ clients: ["android_vr", "default"], playlists });
    const planned = await src.plan({ beginMs: web.get(4663100)!, endMs: web.get(4663114)! });
    expect(planned.map((s) => [s.sq, s.pdtMs])).toEqual(
      Array.from({ length: 14 }, (_, i) => [4663100 + i, web.get(4663100 + i)!]),
    );
    expect(log).toEqual(["resolve android_vr", "resolve default"]);
  });
});

describe("what the broadcast's timestamps say", () => {
  const w = range(4616500, 4616514);
  const both = (c: ClientScript) => harness({ default: c, android_vr: c }).src.plan(w);

  test("present-tense statuses are not evidence about a past window", async () => {
    await expect(both({ resolve: { liveStatus: "post_live" } })).rejects.toThrow(SourceUnreachable);
    await expect(both({ resolve: { liveStatus: "was_live", durationMs: null } })).rejects.toThrow(SourceUnreachable);
    await expect(both({ resolve: { liveStatus: null } })).rejects.toThrow(SourceUnreachable);
    await expect(both({ resolve: { formats: [fmt("232", "x", { height: 1080 })] } })).rejects.toThrow(
      /no HLS format carries/,
    );
    const priv = classifyYtDlpError(`ERROR: [youtube] ErHJBXTmm2Q: ${PRIVATE}`, "ErHJBXTmm2Q");
    expect(priv).toBeInstanceOf(YouTubeStatement);
    await expect(both({ resolve: priv })).rejects.toThrow(SourceUnreachable);
  });

  test("a broadcast that starts after the window, or ended before it, is feed_down", async () => {
    await expect(both({ resolve: { startMs: w.endMs } })).rejects.toThrow(FeedDown);
    await expect(
      both({ resolve: { liveStatus: "was_live", startMs: w.beginMs - 7_200_000, durationMs: 3_600_000 } }),
    ).rejects.toThrow(FeedDown);
    // Ended during the window: footage exists, just not on live HLS.
    await expect(
      both({ resolve: { liveStatus: "was_live", startMs: w.beginMs - 3_600_000, durationMs: 3_605_000 } }),
    ).rejects.toThrow(SourceUnreachable);
  });

  test("an upcoming broadcast had not started by a window that is over", async () => {
    await expect(both({ resolve: { liveStatus: "is_upcoming", startMs: null } })).rejects.toThrow(FeedDown);
    const upcoming = classifyYtDlpError(
      "ERROR: [youtube] ErHJBXTmm2Q: This live event will begin in 3 hours.",
      "ErHJBXTmm2Q",
    );
    await expect(both({ resolve: upcoming })).rejects.toThrow(FeedDown);
  });

  test("an upcoming broadcast's schedule is not evidence while the window is still open", async () => {
    // Scheduled after the window's end, but the window has not ended: it might start early.
    const scheduled = { resolve: { liveStatus: "is_upcoming", startMs: w.endMs + 3_600_000 } };
    const open = harness({ default: scheduled, android_vr: scheduled }, { now: w.endMs - 1 });
    await expect(open.src.plan(w)).rejects.toThrow(WindowNotReady);
  });

  test("one client unreachable means no positive status", async () => {
    const { src } = harness({
      default: { resolve: { startMs: w.endMs } },
      android_vr: { resolve: new SourceUnreachable("HTTP 429") },
    });
    await expect(src.plan(w)).rejects.toThrow(SourceUnreachable);
  });
});

describe("fetch", () => {
  const w = range2(4616500, 4616514);
  const ready = async (script: Parameters<typeof harness>[0]) => {
    const h = harness(script, { twoSeconds: true, now: at2(EDGE.android_vr + 10) });
    await h.src.plan(w);
    return h;
  };

  test("403 re-resolves the manifest and retries with the new signed URL", async () => {
    const { src, log } = await ready({
      default: { get: (gen) => (gen === 1 ? { status: 403, body: new Uint8Array() } : { status: 200, body: SEGMENT }) },
    });
    expect((await src.fetch(seg2(4616500))).bytes).toEqual(SEGMENT);
    expect(log).toEqual([
      "resolve default",
      "get default g1 sq 4616500",
      "resolve default",
      "get default g2 sq 4616500",
    ]);
  });

  test("404 on a segment the fresh playlist still lists is retried, then unreachable, never missing", async () => {
    const gone = () => ({ status: 404, body: new Uint8Array() });
    const { src } = await ready({ default: { get: gone }, android_vr: { get: gone } });
    await expect(src.fetch(seg2(4616500))).rejects.toThrow(SourceUnreachable);
  });

  test("404 on a segment that has left every client's DVR is missing_segments", async () => {
    // After the first resolution, each client's DVR head moves past sq 4616500.
    const aged = (t: string, gen: number) => (gen === 1 ? t : dvrFrom(4616501, 2000)(t));
    const gone = () => ({ status: 404, body: new Uint8Array() });
    const { src } = await ready({ default: { playlist: aged, get: gone }, android_vr: { playlist: aged, get: gone } });
    await expect(src.fetch(seg2(4616500))).rejects.toThrow(FootageMissing);
  });

  test("a planned sq above a fresh playlist's edge is unreachable, not missing", async () => {
    // After the first resolution every client's playlist regresses to end before sq 4616500.
    const regressed = (t: string, gen: number) =>
      gen === 1 ? t : t.split(/\n(?=#EXTINF:2\.0,\nhttps:[^\n]*\/sq\/4616500\/)/)[0]!;
    const gone = () => ({ status: 404, body: new Uint8Array() });
    const { src } = await ready({
      default: { playlist: regressed, get: gone },
      android_vr: { playlist: regressed, get: gone },
    });
    await expect(src.fetch(seg2(4616500))).rejects.toThrow(SourceUnreachable);
  });

  test("defective bodies are retried, then the next client is tried", async () => {
    const { src, log } = await ready({
      default: {
        get: (_g, _sq, call) => ({ status: 200, body: call === 1 ? new Uint8Array() : SEGMENT.subarray(0, 188 * 100) }),
      },
      android_vr: {},
    });
    expect((await src.fetch(seg2(4616500))).payloadHash.length).toBe(32);
    expect(log.filter((l) => l.startsWith("get default")).length).toBe(5);
    expect(log.at(-1)).toBe("get android_vr g1 sq 4616500");
  });

  test("a wrong-rung body moves to the next client at once; on every client it is missing_segments", async () => {
    const one = await ready({ default: { get: () => ({ status: 200, body: OTHER_RUNG }) }, android_vr: {} });
    expect((await one.src.fetch(seg2(4616500))).bytes).toEqual(SEGMENT);
    expect(one.log.filter((l) => l.startsWith("get default")).length).toBe(1);
    expect(one.sleeps()).toBe(0);
    const other = () => ({ status: 200, body: OTHER_RUNG });
    const all = await ready({ default: { get: other }, android_vr: { get: other } });
    await expect(all.src.fetch(seg2(4616500))).rejects.toThrow(FootageMissing);
  });

  test("transport failures and server errors anywhere are unreachable", async () => {
    const { src } = await ready({
      default: { get: () => new SourceUnreachable("curl exit 6: Could not resolve host") },
      android_vr: { get: () => ({ status: 503, body: new Uint8Array() }) },
    });
    await expect(src.fetch(seg2(4616500))).rejects.toThrow(SourceUnreachable);
  });

  test("a snapshot that may not time the window still serves it if it lists the same footage within 1 ms", async () => {
    // android_vr: an odd pair (62 + 58 frames, no net shift) 87 min before its edge, so it fails the time guard, and its
    // anchor printed `ms` later, so its window starts are `ms` after the plan's (default's).
    const set = (sq: number, v: string) => (t: string) =>
      t.replace(new RegExp(`#EXTINF:2\\.0,\\n(https://[^\\n]*/sq/${sq}/)`), `#EXTINF:${v},\n$1`);
    const later = (ms: number) => (t: string) =>
      t.replace(
        /#EXT-X-PROGRAM-DATE-TIME:(.*)/,
        (_, x: string) => `#EXT-X-PROGRAM-DATE-TIME:${new Date(Date.parse(x) + ms).toISOString()}`,
      );
    const android =
      (ms: number, ...more: ((t: string) => string)[]) =>
      (t: string) =>
        [set(4614000, "2.066666"), set(4614001, "1.933333"), later(ms), ...more].reduce((x, f) => f(x), t);
    const read = async (playlist: (t: string) => string) => {
      const h = await ready({ default: { get: () => ({ status: 200, body: OTHER_RUNG }) }, android_vr: { playlist } });
      return h.src.fetch(seg2(4616500));
    };
    // 1 ms: never compared exactly (it is not committed), and close enough to be the same footage.
    expect((await read(android(1))).bytes).toEqual(SEGMENT);
    await expect(read(android(2))).rejects.toThrow(
      /sq 4616500: planned at .*, android_vr places it at .*, more than 1 ms apart/,
    );
    await expect(read(android(0, set(4616513, "2.033333")))).rejects.toThrow(
      /sq 4616513: planned as 60 frames, android_vr lists 61/,
    );
  });

  test("a segment whose access units do not fill its EXTINF is refused", async () => {
    // Served from the 5 s playlists, the 2 s body holds 60 access units where 150 are needed.
    const h = harness({ default: {} });
    await h.src.plan(range(4616500, 4616514));
    await expect(h.src.fetch(seg(4616500))).rejects.toThrow(/60 access units/);
  });
});

// yt-dlp 2026.10.26 composes `<reason>. <subreason>` (extractor/youtube/_video.py, `if not formats:`) and appends
// its login hint (_base.py _youtube_login_hint, common.py _login_hint 'cookies') to any reason containing "sign in".
const LOGIN_HINT =
  "Use --cookies-from-browser or --cookies for the authentication. See  https://github.com/yt-dlp/yt-dlp/wiki/FAQ#how-do-i-pass-cookies-to-yt-dlp  for how to manually pass cookies. Also see  https://github.com/yt-dlp/yt-dlp/wiki/Extractors#exporting-youtube-cookies  for tips on effectively exporting YouTube cookies";
const PRIVATE = `Private video. Sign in if you've been granted access to this video. ${LOGIN_HINT}`;
// The rate-limit rewrite, verbatim from _video.py (unauthenticated session).
const RATE_LIMITED =
  "Video unavailable. This content isn't available, try again later. The current session has been rate-limited by YouTube for up to an hour. It is recommended to use `-t sleep` to add a delay between video requests to avoid exceeding the rate limit. For more information, refer to  https://github.com/yt-dlp/yt-dlp/wiki/Extractors#this-content-isnt-available-try-again-later";

test("yt-dlp errors: only exact statements are recognised; everything else is unreachable", () => {
  const e = (reason: string) => `ERROR: [youtube] ErHJBXTmm2Q: ${reason}`;
  const statement = (s: string) => {
    const c = classifyYtDlpError(s, "ErHJBXTmm2Q");
    return c instanceof YouTubeStatement ? c.statement : "unreachable";
  };
  expect(statement(e("This live event will begin in 3 hours."))).toBe("upcoming");
  expect(statement(e("This live event will begin in a few moments."))).toBe("upcoming");
  expect(statement(e("Premieres in 3 hours"))).toBe("premiere");
  expect(statement(e(PRIVATE))).toBe("private");
  expect(statement(e("Video unavailable. This video has been removed by the uploader"))).toBe("removed");
  expect(
    statement(
      e(
        "Video unavailable. This video is no longer available because the YouTube account associated with this video has been terminated.",
      ),
    ),
  ).toBe("terminated");
  expect(
    statement(e("Video unavailable. This video is no longer available due to a copyright claim by Example Records.")),
  ).toBe("copyright");
  for (const s of [
    e(RATE_LIMITED),
    e("Video unavailable. This content isn't available."),
    e("Video unavailable. This video is not available on this app."),
    e("Video unavailable. YouTube is requiring a captcha challenge before playback"),
    e("Video unavailable"),
    e("Video unavailable. Something YouTube has not said before"),
    e("The uploader has not made this video available in your country"),
    e(
      "Video unavailable. This video contains content from X, who has blocked it in your country on copyright grounds.",
    ),
    e("Join this channel to get access to members-only content like this video, and other exclusive perks."),
    e(`Sign in to confirm you're not a bot. ${LOGIN_HINT}`),
    e(`Sign in to confirm your age. This video may be inappropriate for some users. ${LOGIN_HINT}`),
    e("This live event has ended."),
    e("This live event will begin in 3 hours. Extra text"),
    "ERROR: [youtube] AnotherVideo: This live event will begin in 3 hours.",
    "ERROR: Unable to download API page: HTTP Error 429: Too Many Requests",
    `${e("This live event will begin in 3 hours.")}\n${e("This live event will begin in 3 hours.")}`,
    "",
  ])
    expect(statement(s), s).toBe("unreachable");
});
