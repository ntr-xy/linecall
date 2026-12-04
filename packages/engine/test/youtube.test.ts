// YouTubeSource against a scripted transport: rendition choice, client fallback, 403 re-resolution, body validation,
// live edge. The segment body is a real whole segment (vectors/mpegts: Boston sq 4849211, 2 s at 30 fps).

import { expect, test } from "bun:test";
import { join } from "node:path";
import { FeedUnavailable, SegmentUnavailable, WindowNotReady } from "../src/errors";
import { renditionsFor, YouTubeSource, type HttpResponse, type YtFormat, type YouTubeTransport } from "../src/youtube";

const SEGMENT = await Bun.file(
  join(import.meta.dir, "../../../vectors/mpegts/boston-4849211-itag95-whole.mpegts"),
).bytes();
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

/** A live playlist of 2 s segments sq first..first+n-1 starting at T0 + 2 s · (first − 100). */
const m3u8 = (client: string, first: number, n: number, gen: number, extinfS: number) =>
  [
    "#EXTM3U",
    `#EXT-X-MEDIA-SEQUENCE:${first}`,
    `#EXT-X-PROGRAM-DATE-TIME:${new Date(T0 + 1000 * extinfS * (first - 100)).toISOString()}`,
    ...Array.from({ length: n }, (_, i) => [
      `#EXTINF:${extinfS}.0,`,
      `https://cdn.invalid/${client}/g${gen}/sq/${first + i}/x`,
    ]).flat(),
  ].join("\n");

type Script = {
  formats: Record<string, YtFormat[] | Error>;
  /** Playlist range per client. */
  dvr: Record<string, { first: number; n: number }>;
  /** EXTINF seconds (default 2, the true duration of the segment body). */
  extinfS?: number;
  /** Per segment URL generation: what GET returns (default: the segment). */
  get?: (client: string, gen: number, sq: number, call: number) => HttpResponse;
};

function transport(s: Script) {
  const log: string[] = [];
  const gens: Record<string, number> = {};
  const calls = new Map<string, number>();
  const t: YouTubeTransport = {
    async formats(_video, client) {
      log.push(`resolve ${client}`);
      const f = s.formats[client];
      if (f instanceof Error) throw f;
      gens[client] = (gens[client] ?? 0) + 1;
      return f ?? [];
    },
    async get(url) {
      const m = url.match(/^https:\/\/manifest\.invalid\/(\w+)\//);
      if (m) {
        const { first, n } = s.dvr[m[1]!]!;
        return { status: 200, body: new TextEncoder().encode(m3u8(m[1]!, first, n, gens[m[1]!]!, s.extinfS ?? 2)) };
      }
      const [, client, gen, sq] = url.match(/^https:\/\/cdn\.invalid\/(\w+)\/g(\d+)\/sq\/(\d+)\//)!;
      const call = (calls.get(url) ?? 0) + 1;
      calls.set(url, call);
      log.push(`get ${client} g${gen} sq ${sq}`);
      return s.get?.(client!, Number(gen), Number(sq), call) ?? { status: 200, body: SEGMENT };
    },
    sleep: async () => {},
  };
  return { t, log };
}

const source = (s: Script) => {
  const { t, log } = transport(s);
  return { src: new YouTubeSource("ErHJBXTmm2Q", RUNG, { transport: t }), log };
};
const both = { default: [fmt("232", "default")], android_vr: [fmt("95", "android_vr", { acodec: "mp4a.40.2" })] };
const range = (fromSq: number, toSq: number) => ({
  startMs: T0 + 2000 * (fromSq - 100),
  endMs: T0 + 2000 * (toSq - 100),
});
const seg = (sq: number) => ({ sq, pdtMs: T0 + 2000 * (sq - 100), durMs: 2000 });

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

test("index plans from the default client when its DVR covers the range", async () => {
  const { src } = source({ formats: both, dvr: { default: { first: 100, n: 50 }, android_vr: { first: 0, n: 150 } } });
  const index = await src.index(range(110, 120));
  expect(index[0]).toEqual(seg(100));
  expect(index.length).toBe(50);
});

test("index falls back to android_vr when the window is older than the default client's DVR", async () => {
  const { src, log } = source({
    formats: both,
    dvr: { default: { first: 100, n: 50 }, android_vr: { first: 0, n: 150 } },
  });
  const index = await src.index(range(50, 60));
  expect(index[0]).toEqual(seg(0));
  expect(log).toEqual(["resolve default", "resolve android_vr"]);
  // Fetches start from the client the window was planned on.
  await src.fetch(seg(55));
  expect(log.at(-1)).toBe("get android_vr g1 sq 55");
});

test("a client that cannot resolve is skipped; none resolving is feed_down", async () => {
  const one = source({
    formats: { default: new Error("Sign in to confirm you're not a bot"), android_vr: both.android_vr },
    dvr: { android_vr: { first: 100, n: 50 } },
  });
  expect((await one.src.index(range(110, 120))).length).toBe(50);
  const none = source({ formats: { default: [], android_vr: new Error("offline") }, dvr: {} });
  await expect(none.src.index(range(110, 120))).rejects.toThrow(FeedUnavailable);
});

test("a window past the live edge is not ready (not a reading)", async () => {
  const { src } = source({ formats: both, dvr: { default: { first: 100, n: 50 }, android_vr: { first: 0, n: 150 } } });
  await expect(src.index(range(140, 151))).rejects.toThrow(WindowNotReady);
});

test("403 re-resolves the manifest and retries with the new signed URL", async () => {
  const { src, log } = source({
    formats: both,
    dvr: { default: { first: 100, n: 50 }, android_vr: { first: 0, n: 150 } },
    get: (_c, gen) => (gen === 1 ? { status: 403, body: new Uint8Array() } : { status: 200, body: SEGMENT }),
  });
  await src.index(range(110, 120));
  const got = await src.fetch(seg(110));
  expect(got.bytes).toEqual(SEGMENT);
  expect(log).toEqual(["resolve default", "get default g1 sq 110", "resolve default", "get default g2 sq 110"]);
});

test("an empty 200 body or a short segment is retried; persistent failure moves to the next client", async () => {
  const { src, log } = source({
    formats: both,
    dvr: { default: { first: 100, n: 50 }, android_vr: { first: 0, n: 150 } },
    get: (client, _g, _sq, call) =>
      client === "default"
        ? { status: 200, body: call === 1 ? new Uint8Array() : SEGMENT.subarray(0, 188 * 100) }
        : { status: 200, body: SEGMENT },
  });
  await src.index(range(110, 120));
  const got = await src.fetch(seg(110));
  expect(got.payloadHash.length).toBe(32);
  expect(log.filter((l) => l.startsWith("get default")).length).toBe(5);
  expect(log.at(-1)).toBe("get android_vr g1 sq 110");
});

test("a segment whose access units do not fill its EXTINF is refused", async () => {
  // The body holds 60 frames (2 s at 30 fps); a playlist calling it 5 s needs 150.
  const { src } = source({ formats: { default: both.default }, dvr: { default: { first: 100, n: 50 } }, extinfS: 5 });
  await src.index({ startMs: T0 + 5000 * 10, endMs: T0 + 5000 * 12 });
  await expect(src.fetch({ sq: 110, pdtMs: T0 + 5000 * 10, durMs: 5000 })).rejects.toThrow(/60 access units/);
  // A body cut short is refused too.
  const short = source({
    formats: { default: both.default },
    dvr: { default: { first: 100, n: 50 } },
    get: () => ({ status: 200, body: SEGMENT.subarray(0, 188 * 2000) }),
  });
  await short.src.index(range(110, 120));
  await expect(short.src.fetch(seg(110))).rejects.toThrow(SegmentUnavailable);
});
