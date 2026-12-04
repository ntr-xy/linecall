// YouTubeSource against a scripted transport: rendition choice, client fallback, 403 re-resolution, body validation,
// live edge, and the classification of every failure (errors.ts). The segment body is a real whole segment
// (vectors/mpegts: Boston sq 4849211, 720p30 avc1.4d401f, 2 s).

import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FeedDown, FeedInconsistent, FootageMissing, SourceUnreachable, WindowNotReady } from "../src/errors";
import {
  classifyYtDlpError,
  renditionsFor,
  YouTubeSource,
  type HttpResponse,
  type YouTubeTransport,
  type YtFormat,
} from "../src/youtube";

const SEGMENT = await Bun.file(
  join(import.meta.dir, "../../../vectors/mpegts/boston-4849211-itag95-whole.mpegts"),
).bytes();
/** The same segment with its SPS level patched (avc1.4d401f -> avc1.4d4028): well-formed, another encode. */
const OTHER_RUNG = (() => {
  const b = SEGMENT.slice();
  const at = b.findIndex((x, i) => x === 0x67 && b[i + 1] === 0x4d && b[i + 2] === 0x40 && b[i + 3] === 0x1f);
  b[at + 3] = 0x28;
  return b;
})();
const RUNG = { width: 1280, height: 720, fps: 30, codec: "avc1.4d401f" };
const T0 = Date.parse("2026-12-03T22:00:00Z");

const fmt = (id: string, client: string, extra: Partial<YtFormat> = {}): YtFormat => ({
  format_id: id,
  protocol: "m3u8_native",
  width: 1280,
  height: 720,
  fps: 30,
  vcodec: "avc1.4D401F",
  acodec: "none",
  url: `https://manifest.invalid/${client}/${id}/index.m3u8`,
  http_headers: { "User-Agent": client },
  ...extra,
});

type ClientScript = {
  /** What resolution does: an error to throw, or the live status and formats (default: is_live with the rung). */
  resolve?: Error | { liveStatus: string | null; formats?: YtFormat[] };
  /** Playlist: 2 s segments sq first..first+n-1, sq 100 at T0. */
  first?: number;
  n?: number;
  ended?: boolean;
  /** Shift every PDT by this many ms (to make clients disagree). */
  shiftMs?: number;
  /** Omit the PDT tag. */
  noPdt?: boolean;
  /** A 3 s hole in the timeline before this sq. */
  holeBefore?: number;
  /** What a segment GET returns (default: the segment). */
  get?: (gen: number, sq: number, call: number) => HttpResponse | Error;
};

const m3u8 = (client: string, c: ClientScript, gen: number) => {
  const first = c.first ?? 100;
  const lines = ["#EXTM3U", `#EXT-X-MEDIA-SEQUENCE:${first}`];
  const pdt = (sq: number) =>
    T0 + 2000 * (sq - 100) + (c.shiftMs ?? 0) + (c.holeBefore && sq >= c.holeBefore ? 3000 : 0);
  if (!c.noPdt) lines.push(`#EXT-X-PROGRAM-DATE-TIME:${new Date(pdt(first)).toISOString()}`);
  for (let sq = first; sq < first + (c.n ?? 50); sq++) {
    if (sq === c.holeBefore)
      lines.push("#EXT-X-DISCONTINUITY", `#EXT-X-PROGRAM-DATE-TIME:${new Date(pdt(sq)).toISOString()}`);
    lines.push("#EXTINF:2.0,", `https://cdn.invalid/${client}/g${gen}/sq/${sq}/x`);
  }
  if (c.ended) lines.push("#EXT-X-ENDLIST");
  return lines.join("\n");
};

function transport(script: Record<string, ClientScript>) {
  const log: string[] = [];
  const gens: Record<string, number> = {};
  const calls = new Map<string, number>();
  let sleeps = 0;
  const t: YouTubeTransport = {
    async resolve(_video, client) {
      log.push(`resolve ${client}`);
      const c = script[client] ?? { resolve: new SourceUnreachable(`${client}: not scripted`) };
      if (c.resolve instanceof Error) throw c.resolve;
      gens[client] = (gens[client] ?? 0) + 1;
      return {
        liveStatus: c.resolve ? c.resolve.liveStatus : "is_live",
        formats: c.resolve?.formats ?? [
          client === "default" ? fmt("232", client) : fmt("95", client, { acodec: "mp4a.40.2" }),
        ],
      };
    },
    async get(url) {
      const m = url.match(/^https:\/\/manifest\.invalid\/(\w+)\//);
      if (m) return { status: 200, body: new TextEncoder().encode(m3u8(m[1]!, script[m[1]!]!, gens[m[1]!]!)) };
      const [, client, gen, sq] = url.match(/^https:\/\/cdn\.invalid\/(\w+)\/g(\d+)\/sq\/(\d+)\//)!;
      const call = (calls.get(url) ?? 0) + 1;
      calls.set(url, call);
      log.push(`get ${client} g${gen} sq ${sq}`);
      const r = script[client!]!.get?.(Number(gen), Number(sq), call) ?? { status: 200, body: SEGMENT };
      if (r instanceof Error) throw r;
      return r;
    },
    sleep: async () => {
      sleeps++;
    },
  };
  return { t, log, sleeps: () => sleeps };
}

const source = (script: Record<string, ClientScript>) => {
  const { t, log, sleeps } = transport(script);
  return { src: new YouTubeSource("ErHJBXTmm2Q", RUNG, { transport: t }), log, sleeps };
};
/** The tracking range of sq from..to (2 s segments). */
const range = (fromSq: number, toSq: number) => ({
  beginMs: T0 + 2000 * (fromSq - 100),
  endMs: T0 + 2000 * (toSq - 100),
});
const seg = (sq: number) => ({ sq, pdtMs: T0 + 2000 * (sq - 100), durMs: 2000 });
const deepDvr = { first: 0, n: 150 };

test("rendition: the HLS format carrying exactly the rung, video-only first", () => {
  const formats = [
    fmt("231", "d", { width: 854, height: 480 }),
    fmt("95", "d", { acodec: "mp4a.40.2" }),
    fmt("232", "d"),
    fmt("300", "d", { fps: 60 }),
    fmt("999", "d", { protocol: "https" }),
  ];
  expect(renditionsFor(formats, RUNG).map((f) => f.format_id)).toEqual(["232", "95"]);
});

describe("plan", () => {
  test("from the default client when its DVR covers the range", async () => {
    const { src, log } = source({ default: {}, android_vr: deepDvr });
    expect(await src.plan(range(110, 120))).toEqual(Array.from({ length: 10 }, (_, i) => seg(110 + i)));
    expect(log).toEqual(["resolve default"]);
  });

  test("falls back to android_vr when the window is older than the default client's DVR", async () => {
    const { src, log } = source({ default: {}, android_vr: deepDvr });
    expect((await src.plan(range(50, 60)))[0]).toEqual(seg(50));
    await src.fetch(seg(55));
    expect(log).toEqual(["resolve default", "resolve android_vr", "get android_vr g1 sq 55"]);
  });

  test("a window past the live edge is not ready", async () => {
    const { src } = source({ default: {} });
    await expect(src.plan(range(140, 151))).rejects.toThrow(WindowNotReady);
  });

  test("feed_down needs every client's positive answer", async () => {
    const notLive = { resolve: { liveStatus: "post_live" } };
    await expect(source({ default: notLive, android_vr: notLive }).src.plan(range(110, 120))).rejects.toThrow(FeedDown);
    const offline = { resolve: new FeedDown("This live event will begin in 3 hours") };
    await expect(source({ default: offline, android_vr: notLive }).src.plan(range(110, 120))).rejects.toThrow(FeedDown);
    const noRung = { resolve: { liveStatus: "is_live", formats: [fmt("232", "x", { height: 1080 })] } };
    await expect(source({ default: noRung, android_vr: noRung }).src.plan(range(110, 120))).rejects.toThrow(
      /no HLS format carries/,
    );
    await expect(
      source({ default: { noPdt: true }, android_vr: { noPdt: true } }).src.plan(range(110, 120)),
    ).rejects.toThrow(FeedDown);
    await expect(
      source({ default: { ended: true, n: 15 }, android_vr: { ended: true, n: 15 } }).src.plan(range(110, 120)),
    ).rejects.toThrow(/stream ended/);
    await expect(
      source({ default: { holeBefore: 115 }, android_vr: { holeBefore: 115 } }).src.plan(range(110, 120)),
    ).rejects.toThrow(/hole before sq 115/);
    // One client down, the other unreachable: nothing positive about the window from every client.
    await expect(
      source({ default: notLive, android_vr: { resolve: new SourceUnreachable("Sign in to confirm") } }).src.plan(
        range(110, 120),
      ),
    ).rejects.toThrow(SourceUnreachable);
  });

  test("one client down or unreachable is not the feed's state when another covers the window", async () => {
    const { src } = source({ default: { resolve: new SourceUnreachable("HTTP 429") }, android_vr: {} });
    expect((await src.plan(range(110, 120))).length).toBe(10);
  });

  test("footage outside every client's DVR is missing_segments, unless a client was unreachable", async () => {
    await expect(source({ default: {}, android_vr: { first: 80 } }).src.plan(range(50, 60))).rejects.toThrow(
      FootageMissing,
    );
    await expect(
      source({ default: {}, android_vr: { resolve: new SourceUnreachable("timeout") } }).src.plan(range(50, 60)),
    ).rejects.toThrow(SourceUnreachable);
  });

  test("clients that place the same sq at different times are inconsistent", async () => {
    const { src } = source({ default: { first: 100 }, android_vr: { ...deepDvr, shiftMs: 1 } });
    await expect(src.plan(range(50, 60))).rejects.toThrow(FeedInconsistent);
  });
});

describe("fetch", () => {
  test("403 re-resolves the manifest and retries with the new signed URL", async () => {
    const { src, log } = source({
      default: { get: (gen) => (gen === 1 ? { status: 403, body: new Uint8Array() } : { status: 200, body: SEGMENT }) },
    });
    await src.plan(range(110, 120));
    expect((await src.fetch(seg(110))).bytes).toEqual(SEGMENT);
    expect(log).toEqual(["resolve default", "get default g1 sq 110", "resolve default", "get default g2 sq 110"]);
  });

  test("defective bodies are retried, then the next client is tried", async () => {
    const { src, log } = source({
      default: {
        get: (_g, _sq, call) => ({ status: 200, body: call === 1 ? new Uint8Array() : SEGMENT.subarray(0, 188 * 100) }),
      },
      android_vr: {},
    });
    await src.plan(range(110, 120));
    expect((await src.fetch(seg(110))).payloadHash.length).toBe(32);
    expect(log.filter((l) => l.startsWith("get default")).length).toBe(5);
    expect(log.at(-1)).toBe("get android_vr g1 sq 110");
  });

  test("a wrong-rung body moves to the next client at once; on every client it is missing_segments", async () => {
    const one = source({ default: { get: () => ({ status: 200, body: OTHER_RUNG }) }, android_vr: {} });
    await one.src.plan(range(110, 120));
    expect((await one.src.fetch(seg(110))).bytes).toEqual(SEGMENT);
    expect(one.log.filter((l) => l.startsWith("get default")).length).toBe(1);
    expect(one.sleeps()).toBe(0);
    const all = source({
      default: { get: () => ({ status: 200, body: OTHER_RUNG }) },
      android_vr: { get: () => ({ status: 200, body: OTHER_RUNG }) },
    });
    await all.src.plan(range(110, 120));
    await expect(all.src.fetch(seg(110))).rejects.toThrow(FootageMissing);
  });

  test("404/410 from every client is missing_segments; transient failures anywhere are unreachable", async () => {
    const gone = (status: number) => () => ({ status, body: new Uint8Array() });
    const missing = source({ default: { get: gone(404) }, android_vr: { get: gone(410) } });
    await missing.src.plan(range(110, 120));
    await expect(missing.src.fetch(seg(110))).rejects.toThrow(FootageMissing);
    const mixed = source({ default: { get: gone(404) }, android_vr: { get: gone(429) } });
    await mixed.src.plan(range(110, 120));
    await expect(mixed.src.fetch(seg(110))).rejects.toThrow(SourceUnreachable);
    const offline = source({
      default: { get: () => new SourceUnreachable("curl exit 6: Could not resolve host") },
      android_vr: { get: gone(503) },
    });
    await offline.src.plan(range(110, 120));
    await expect(offline.src.fetch(seg(110))).rejects.toThrow(SourceUnreachable);
  });

  test("an sq absent from a freshly resolved playlist is missing on that client", async () => {
    const { src } = source({ default: { first: 100, n: 50 }, android_vr: { first: 100, n: 50 } });
    await src.plan(range(110, 120));
    await expect(src.fetch(seg(160))).rejects.toThrow(/not in its current playlist/);
    await expect(src.fetch(seg(160))).rejects.toThrow(FootageMissing);
  });

  test("a segment whose access units do not fill its EXTINF is refused", async () => {
    // The body holds 60 frames (2 s at 30 fps); fetched as a 5 s segment it would need 150.
    const { src } = source({ default: {} });
    await src.plan(range(110, 120));
    await expect(src.fetch({ ...seg(110), durMs: 5000 })).rejects.toThrow(/60 access units/);
  });
});

test("yt-dlp errors: YouTube's own statements are feed_down, everything else unreachable", () => {
  const down = [
    "ERROR: [youtube] ErHJBXTmm2Q: This live event will begin in 3 hours.",
    "ERROR: [youtube] ErHJBXTmm2Q: Video unavailable. This video has been removed by the uploader",
    "ERROR: [youtube] ErHJBXTmm2Q: This video is private",
  ];
  const unreachable = [
    "ERROR: [youtube] ErHJBXTmm2Q: Sign in to confirm you're not a bot. Use --cookies-from-browser",
    "ERROR: [youtube] ErHJBXTmm2Q: Video unavailable. The uploader has not made this video available in your country",
    "ERROR: Unable to download API page: HTTP Error 429: Too Many Requests",
    "ERROR: [youtube] ErHJBXTmm2Q: Unable to download webpage: <urlopen error [Errno 8] nodename nor servname provided>",
    "WARNING: [youtube] No supported JavaScript runtime could be found\nERROR: [youtube] ErHJBXTmm2Q: Requested format is not available",
    "",
  ];
  for (const s of down) expect(classifyYtDlpError(s), s).toBeInstanceOf(FeedDown);
  for (const s of unreachable) expect(classifyYtDlpError(s), s).toBeInstanceOf(SourceUnreachable);
});
