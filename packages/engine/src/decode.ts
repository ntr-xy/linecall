// The decoder stage: the pinned ffmpeg turns a window's segments into raw frames for one FramePlan.
//
// - What is decoded is the evidence itself: each segment's video payload (core's videoPayload, the bytes its payload
//   hash covers) as an H.264 elementary stream, not the container. Decoding the payload gives the same pixels and
//   frame count as decoding the TS (measured on the Tokyo captures), and nothing outside the evidence can reach ffmpeg.
// - Single-threaded, bit-exact and SIMD-free (`-cpuflags 0`). SIMD must be off: ffmpeg 9.0.2 on arm64 produces
//   different pixels with SIMD on than off, SIMD code differs between CPU families, and the C path is the same
//   everywhere. On the C path `bitexact` and `full_chroma_inp` change nothing, so specs cannot carry them.
// - The YUV→BGR conversion is explicit: the spec's matrix, range, rounding and chroma filter (decode.convert), at full
//   resolution before cropping (so an odd crop offset never lands inside a chroma-subsampled block). Nothing is left
//   to ffmpeg's defaults or the stream's metadata.
// - Frames are sampled on the stream's absolute frame number (first segment's PDT × fps, plus the frame's position):
//   two windows that share a segment sample the same frames of it. A sampled frame's number is its position in the
//   decode, so every decoded frame is counted (a second ffmpeg output, one framecrc line per decoded frame, on stderr)
//   and must equal the access units fed in: a dropped or invented frame would shift every number after it.
// - Engine.create runs a decode self-test against a pinned hash, so a build of ffmpeg that decodes or converts
//   differently is refused before any read.
// The engine refuses to run unless ffmpeg's major.minor equals the spec's. The decoder is paced by its consumer (the
// detector), so its deadline is generous; it is killed as soon as the consumer stops early or throws.

import { segmentEvidence, videoPayload, type Spec } from "@parallax/core";
import { EngineRefusal, ReadTimedOut } from "./errors";
import type { Decoder, Frame, FramePlan } from "./pipeline";
import { runTool, ToolFailure, trackChild } from "./proc";
import type { FetchedSegment } from "./segment";

/** Default bound on one window's decode, consumer time included (detection of a window takes minutes under load). */
export const DECODE_DEADLINE_MS = 30 * 60_000;

/** The version of the ffmpeg-suite binary `bin`, as major.minor.patch ("9.0" is reported as "9.0.0"). */
export async function toolVersion(bin: string): Promise<string> {
  let r;
  try {
    r = await runTool([bin, "-version"], { timeoutMs: 30_000 });
  } catch (e) {
    if (e instanceof ToolFailure) throw new EngineRefusal(e.message);
    throw e;
  }
  const first = new TextDecoder().decode(r.stdout).split("\n")[0] ?? "";
  const m = first.match(/^\S+ version n?(\d+)\.(\d+)(?:\.(\d+))?\b/);
  if (r.code !== 0 || !m) throw new EngineRefusal(`cannot determine the version of ${bin}: ${first}`);
  return `${Number(m[1])}.${Number(m[2])}.${Number(m[3] ?? 0)}`;
}

const majorMinor = (v: string) => v.split(".").slice(0, 2).join(".");

/**
 * The first sampled frame of a run of segments, counted from its first frame: the stream's absolute frame number of
 * that frame is floor(pdtMs × fps / 1000), and a frame is sampled iff its absolute number is a multiple of `every`.
 */
export function firstSampled(firstPdtMs: number, fps: number, every: number): number {
  const absolute = Math.floor((firstPdtMs * fps) / 1000);
  return (every - (absolute % every)) % every;
}

/** The number of sampled frames among `frames` frames whose first sampled one is `first`. */
export const sampledCount = (frames: number, first: number, every: number) =>
  frames > first ? Math.ceil((frames - first) / every) : 0;

type Recipe = Pick<Spec["decode"], "convert" | "resize">;

/** The libswscale flags of a conversion: only the ones that change its output (core's spec.ts). */
export function convertFlags(c: Spec["decode"]["convert"]): string {
  if (c.rounding === "fast") return "bilinear";
  return [c.chroma, "accurate_rnd", ...(c.fullChromaInterpolation ? ["full_chroma_int"] : [])].join("+");
}

/** The decode self-test: a fixed recipe over a pinned segment, with the hash every correct build must give. */
export const DECODE_SELF_TEST = {
  /** vectors/mpegts/boston-4849211-itag95-whole.mpegts: 2 s of 720p30 H.264. */
  segmentSha256: "b0c187316c9822861fbf1068ea4070274cabd0766e66197ae777ae0e5150922a",
  plan: {
    firstSampled: 0,
    sampleEvery: 1,
    crop: { x: 0, y: 0, w: 1280, h: 720 },
    scale: { w: 320, h: 180 },
    pad: { w: 320, h: 192, gray: 114 },
    pixelFormat: "bgr24",
  } satisfies FramePlan,
  recipe: {
    convert: { rounding: "accurate", chroma: "bilinear", fullChromaInterpolation: false, matrix: "bt709", range: "tv" },
    resize: { scaler: "bilinear" },
  } satisfies Recipe,
  frames: 60,
  /** sha256 of all 60 output frames, ffmpeg 9.0.2 (darwin arm64, C path). */
  sha256: "4eee9a0e6f21827109003e486de14a94c8697b2efe7749d1dfa8204ae717d21d",
};

export class FfmpegDecoder implements Decoder {
  private constructor(
    readonly version: string,
    private readonly recipe: Recipe,
    private readonly bin: string,
    private readonly deadlineMs: number,
  ) {}

  /**
   * Refuses (EngineRefusal) unless ffmpeg's major.minor is the spec's.
   */
  static async create(
    decode: Spec["decode"],
    opts: { bin?: string; deadlineMs?: number } = {},
  ): Promise<FfmpegDecoder> {
    const bin = opts.bin ?? "ffmpeg";
    const version = await toolVersion(bin);
    if (majorMinor(version) !== decode.ffmpeg)
      throw new EngineRefusal(`ffmpeg ${version} does not match the spec's ffmpeg ${decode.ffmpeg}`);
    return new FfmpegDecoder(version, decode, bin, opts.deadlineMs ?? DECODE_DEADLINE_MS);
  }

  /** Refuses (EngineRefusal) unless this ffmpeg decodes the pinned self-test segment to the pinned pixels. */
  async selfTest(segmentBytes: Uint8Array): Promise<void> {
    const t = DECODE_SELF_TEST;
    const sha = (b: Uint8Array) => new Bun.CryptoHasher("sha256").update(b).digest("hex");
    if (sha(segmentBytes) !== t.segmentSha256) throw new EngineRefusal("decode self-test segment has the wrong sha256");
    const self = new FfmpegDecoder(this.version, t.recipe, this.bin, 60_000);
    const h = new Bun.CryptoHasher("sha256");
    let n = 0;
    for await (const f of self.frames(
      [{ sq: 0, pdtMs: 0, durMs: 2000, bytes: segmentBytes, payloadHash: new Uint8Array(32) }],
      t.plan,
    )) {
      h.update(f.pixels);
      n++;
    }
    const got = h.digest("hex");
    if (n !== t.frames || got !== t.sha256)
      throw new EngineRefusal(
        `ffmpeg ${this.version} decodes the self-test segment to ${n} frames with sha256 ${got}; the engine pins ${t.frames} frames, ${t.sha256}`,
      );
  }

  async *frames(segments: readonly FetchedSegment[], plan: FramePlan): AsyncGenerator<Frame> {
    const { crop, scale, pad } = plan;
    const { convert, resize } = this.recipe;
    const gray = pad.gray.toString(16).padStart(2, "0");
    const every = plan.sampleEvery;
    const vf = [
      `select='not(mod(n+${(every - plan.firstSampled) % every}\\,${every}))'`,
      `scale=flags=${convertFlags(convert)}:in_color_matrix=${convert.matrix}:in_range=${convert.range}`,
      `format=${plan.pixelFormat}`,
      `crop=${crop.w}:${crop.h}:${crop.x}:${crop.y}`,
      `scale=${scale.w}:${scale.h}:flags=${resize.scaler}`,
      `pad=${pad.w}:${pad.h}:0:0:color=0x${gray.repeat(3)}`,
    ].join(",");
    const proc = Bun.spawn(
      [
        this.bin,
        ...["-nostdin", "-v", "error", "-cpuflags", "0", "-threads", "1", "-fflags", "+bitexact"],
        ...["-f", "h264", "-i", "pipe:0", "-map", "0:v:0", "-vf", vf, "-fps_mode", "passthrough"],
        ...["-flags", "+bitexact", "-f", "rawvideo", "-pix_fmt", plan.pixelFormat, "pipe:1"],
        // Every decoded frame, unsampled: a framecrc line each (of the wrapped frame, so nothing is computed per pixel).
        ...["-map", "0:v:0", "-fps_mode", "passthrough", "-c:v", "wrapped_avframe", "-f", "framecrc", "pipe:2"],
      ],
      {
        stdin: new Blob(segments.map((s) => videoPayload(s.bytes).payload)),
        stdout: "pipe",
        stderr: "pipe",
        timeout: this.deadlineMs,
        killSignal: "SIGKILL",
      },
    );
    trackChild(proc.pid, false, proc.exited);
    let finished = false;
    try {
      const stderr = new Response(proc.stderr).text();
      const frameBytes = pad.w * pad.h * (plan.pixelFormat === "bgr24" ? 3 : 1);
      let frame = new Uint8Array(frameBytes);
      let filled = 0;
      let k = 0;
      for await (const chunk of proc.stdout) {
        let at = 0;
        while (at < chunk.length) {
          const n = Math.min(frameBytes - filled, chunk.length - at);
          frame.set(chunk.subarray(at, at + n), filled);
          filled += n;
          at += n;
          if (filled === frameBytes) {
            yield { index: plan.firstSampled + k++ * every, pixels: frame };
            frame = new Uint8Array(frameBytes);
            filled = 0;
          }
        }
      }
      const code = await proc.exited;
      finished = true;
      // Bun sets `killed` on any exit; only the signal says the deadline (or someone) killed ffmpeg.
      if (proc.signalCode === "SIGKILL")
        throw new ReadTimedOut(`ffmpeg decode was killed (deadline ${this.deadlineMs} ms)`);
      // stderr: framecrc's header (#…) and one line per decoded frame ("0, dts, pts, duration, size, crc"), and
      // ffmpeg's own messages.
      const lines = (await stderr).split("\n").filter((l) => l !== "" && !l.startsWith("#"));
      const decoded = lines.filter((l) => /^0,\s*-?\d+,\s*-?\d+,/.test(l)).length;
      const messages = lines.filter((l) => !/^0,\s*-?\d+,\s*-?\d+,/.test(l)).join("\n");
      if (code !== 0) throw new Error(`ffmpeg decode failed (exit ${code}): ${messages}`);
      if (filled !== 0) throw new Error(`ffmpeg output ends with a partial frame (${filled} of ${frameBytes} bytes)`);
      const fed = segments.reduce((n, s) => n + segmentEvidence(s.bytes).accessUnits, 0);
      if (decoded !== fed)
        throw new Error(`ffmpeg decoded ${decoded} frames from ${fed} access units${messages ? `: ${messages}` : ""}`);
    } finally {
      // The consumer stopped early or threw: don't leave ffmpeg running.
      if (!finished) proc.kill("SIGKILL");
    }
  }
}
