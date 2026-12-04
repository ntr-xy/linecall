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
//   to ffmpeg's defaults or the stream's metadata. A luma plan (the view check's) takes the decoded Y plane as coded,
//   with no conversion at all (`extractplanes`), so it does not depend on the conversion recipe.
// - Frames are sampled on the stream's absolute frame number (first segment's PDT × fps, plus the frame's position):
//   two windows that share a segment sample the same frames of it. A sampled frame's number is its position in the
//   decode, so every decoded frame is counted (a second ffmpeg output, one framecrc line per decoded frame, on stderr)
//   and must equal the access units fed in: a dropped or invented frame would shift every number after it.
// - Engine.create runs the decode self-tests (DECODE_SELF_TESTS) against pinned hashes, so a build of ffmpeg, or a
//   change to this file, that decodes, converts, crops, scales or samples differently is refused before any read.
// The engine refuses to run unless ffmpeg's major.minor equals the spec's. The decoder is paced by its consumer (the
// detector); it is killed at the read's deadline (deadline.ts), or as soon as the consumer stops early or throws.

import { segmentEvidence, videoPayload, type Spec } from "@parallax/core";
import { Deadline } from "./deadline";
import { EngineRefusal, ReadTimedOut } from "./errors";
import type { Decoder, Frame, FramePlan } from "./pipeline";
import { runTool, ToolFailure, trackChild } from "./proc";
import type { FetchedSegment } from "./segment";

/** The bound on the decode self-tests (at engine creation, not part of a read). */
const SELF_TEST_BUDGET_MS = 60_000;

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

/** The decode self-test segment: vectors/mpegts/boston-4849211-itag95-whole.mpegts, 2 s of 720p30 H.264 tagged bt709/tv. */
export const SELF_TEST_SEGMENT = {
  sha256: "b0c187316c9822861fbf1068ea4070274cabd0766e66197ae777ae0e5150922a",
  frames: 60,
};

const ACCURATE = { rounding: "accurate", chroma: "bilinear", fullChromaInterpolation: false } as const;
const FULL_FRAME = {
  crop: { x: 0, y: 0, w: 1280, h: 720 },
  scale: { w: 320, h: 180 },
  pad: { w: 320, h: 192, gray: 114 },
};
/** The whole 1280x720 picture, unscaled: the view check's luma geometry for this segment. */
const WHOLE_PICTURE = {
  crop: { x: 0, y: 0, w: 1280, h: 720 },
  scale: { w: 1280, h: 720 },
  pad: { w: 1280, h: 720, gray: 0 },
};
/** The frozen 640x320 spec's geometry (ROI [2300, 5000, 8200, 9800] of 1280x720, letterboxed into 640x320). */
const SPEC_GEOMETRY = {
  crop: { x: 294, y: 360, w: 755, h: 346 },
  scale: { w: 640, h: 293 },
  pad: { w: 640, h: 320, gray: 114 },
};

/**
 * The decode self-tests: fixed recipes over the pinned segment, each with the sha256 of all its output frames that
 * every correct build gives (ffmpeg 9.0.2, darwin arm64, C path). Each pins what the others cannot see; the hash a
 * plausible mistake gives instead is noted (measured on that build).
 */
export const DECODE_SELF_TESTS: readonly { name: string; plan: FramePlan; recipe: Recipe; sha256: string }[] = [
  {
    // The accurate conversion at full frame: chroma filter, accurate_rnd. (fast flags: ae087a52…)
    name: "accurate conversion",
    plan: { firstSampled: 0, sampleEvery: 1, ...FULL_FRAME, pixelFormat: "bgr24" },
    recipe: { convert: { ...ACCURATE, matrix: "bt709", range: "tv" }, resize: { scaler: "bilinear" } },
    sha256: "4eee9a0e6f21827109003e486de14a94c8697b2efe7749d1dfa8204ae717d21d",
  },
  {
    // The spec's matrix and range override the stream's tags (bt709/tv): taking the tagged matrix gives 81a5df7f…,
    // the tagged range 3ca5e8a6…, both 4eee9a0e….
    name: "matrix and range unlike the stream's tags",
    plan: { firstSampled: 0, sampleEvery: 1, ...FULL_FRAME, pixelFormat: "bgr24" },
    recipe: { convert: { ...ACCURATE, matrix: "bt601", range: "pc" }, resize: { scaler: "bilinear" } },
    sha256: "1a1329610645f94838b215c366f18463903c39572239b8a045498d3b35dbc85d",
  },
  {
    // Fast rounding (flags "bilinear", no accurate_rnd: accurate gives 4eee9a0e…). Also the SIMD-off pin: on this
    // build SIMD changes only the fast path's pixels (SIMD on: dec6d00c…), so this case refuses a decoder without
    // -cpuflags 0.
    name: "fast rounding, SIMD off",
    plan: { firstSampled: 0, sampleEvery: 1, ...FULL_FRAME, pixelFormat: "bgr24" },
    recipe: { convert: { rounding: "fast", matrix: "bt709", range: "tv" }, resize: { scaler: "bilinear" } },
    sha256: "ae087a523199b9a4d67fcf21fecc34b857a9f598fcebc12ad5c8db6b13b3f922",
  },
  {
    // The frozen spec's crop, resize and letterbox (a crop one pixel to the right: bc80bf04…).
    name: "spec geometry",
    plan: { firstSampled: 0, sampleEvery: 3, ...SPEC_GEOMETRY, pixelFormat: "bgr24" },
    recipe: { convert: { ...ACCURATE, matrix: "bt709", range: "tv" }, resize: { scaler: "bilinear" } },
    sha256: "6e48b556ff5189736ec4c52231a12512994409a61bdb344c97a2ee755ea9bf90",
  },
  {
    // A select phase other than 0: frames 2, 5, …, 59 (phase 0: 6e48b556…; phase 1: eebb7475…).
    name: "select phase",
    plan: { firstSampled: 2, sampleEvery: 3, ...SPEC_GEOMETRY, pixelFormat: "bgr24" },
    recipe: { convert: { ...ACCURATE, matrix: "bt709", range: "tv" }, resize: { scaler: "bilinear" } },
    sha256: "dcd86d69a8aa43f4365d758e2869e9c7e1b55198e46413db54bb4644994b1ba8",
  },
  {
    // The decoded Y plane, untouched: the same bytes as the first plane of `-pix_fmt yuv420p` raw output. Under
    // bt709/tv, where a conversion shows: `format=gray` in place of `extractplanes` gives 7ee45e6e…, and the
    // conversion followed by `format=gray` 2d43967c… (these bytes only under bt601/pc).
    name: "luma plane",
    plan: { firstSampled: 0, sampleEvery: 1, ...WHOLE_PICTURE, pixelFormat: "luma" },
    recipe: { convert: { ...ACCURATE, matrix: "bt709", range: "tv" }, resize: { scaler: "bilinear" } },
    sha256: "ddc9f586b38fedd07c8692a062db818a8d69f613b166bbfa377683a97a8faf5d",
  },
];

export class FfmpegDecoder implements Decoder {
  private constructor(
    readonly version: string,
    private readonly recipe: Recipe,
    private readonly bin: string,
  ) {}

  /**
   * Refuses (EngineRefusal) unless ffmpeg's major.minor is the spec's.
   */
  static async create(decode: Spec["decode"], opts: { bin?: string } = {}): Promise<FfmpegDecoder> {
    const bin = opts.bin ?? "ffmpeg";
    const version = await toolVersion(bin);
    if (majorMinor(version) !== decode.ffmpeg)
      throw new EngineRefusal(`ffmpeg ${version} does not match the spec's ffmpeg ${decode.ffmpeg}`);
    return new FfmpegDecoder(version, decode, bin);
  }

  /**
   * Refuses (EngineRefusal) unless this ffmpeg decodes the pinned self-test segment to the pinned pixels and frame
   * numbers under every self-test recipe (run concurrently: each decode is single-threaded).
   */
  async selfTest(segmentBytes: Uint8Array): Promise<void> {
    const sha = (b: Uint8Array) => new Bun.CryptoHasher("sha256").update(b).digest("hex");
    if (sha(segmentBytes) !== SELF_TEST_SEGMENT.sha256)
      throw new EngineRefusal("decode self-test segment has the wrong sha256");
    const segment = { sq: 0, pdtMs: 0, durMs: 2000, bytes: segmentBytes, payloadHash: new Uint8Array(32) };
    const deadline = Deadline.after(SELF_TEST_BUDGET_MS);
    const failures = await Promise.all(
      DECODE_SELF_TESTS.map(async (t) => {
        const self = new FfmpegDecoder(this.version, t.recipe, this.bin);
        const h = new Bun.CryptoHasher("sha256");
        const indices: number[] = [];
        for await (const f of self.frames([segment], t.plan, deadline)) {
          h.update(f.pixels);
          indices.push(f.index);
        }
        const { firstSampled: first, sampleEvery: every } = t.plan;
        const want = Array.from(
          { length: sampledCount(SELF_TEST_SEGMENT.frames, first, every) },
          (_, k) => first + k * every,
        );
        const got = h.digest("hex");
        if (got !== t.sha256 || indices.join() !== want.join())
          return `${t.name}: frames [${indices.join(",")}] sha256 ${got}; pinned [${want.join(",")}] ${t.sha256}`;
        return null;
      }),
    );
    const failed = failures.filter((f) => f !== null);
    if (failed.length)
      throw new EngineRefusal(`ffmpeg ${this.version} fails the decode self-test: ${failed.join("; ")}`);
  }

  async *frames(segments: readonly FetchedSegment[], plan: FramePlan, deadline: Deadline): AsyncGenerator<Frame> {
    const { crop, scale, pad } = plan;
    const { convert, resize } = this.recipe;
    const gray = pad.gray.toString(16).padStart(2, "0");
    const every = plan.sampleEvery;
    // BGR: the explicit conversion. Luma: the decoded Y plane as coded, no conversion (`format=gray` would run one:
    // its pixels depend on the matrix and range, measured).
    const pixels =
      plan.pixelFormat === "bgr24"
        ? [
            `scale=flags=${convertFlags(convert)}:in_color_matrix=${convert.matrix}:in_range=${convert.range}`,
            "format=bgr24",
          ]
        : ["extractplanes=y"];
    const vf = [
      `select='not(mod(n+${(every - plan.firstSampled) % every}\\,${every}))'`,
      ...pixels,
      `crop=${crop.w}:${crop.h}:${crop.x}:${crop.y}`,
      `scale=${scale.w}:${scale.h}:flags=${resize.scaler}`,
      `pad=${pad.w}:${pad.h}:0:0:color=0x${gray.repeat(3)}`,
    ].join(",");
    const proc = Bun.spawn(
      [
        this.bin,
        ...["-nostdin", "-v", "error", "-cpuflags", "0", "-threads", "1", "-fflags", "+bitexact"],
        ...["-f", "h264", "-i", "pipe:0", "-map", "0:v:0", "-vf", vf, "-fps_mode", "passthrough"],
        ...[
          "-flags",
          "+bitexact",
          "-f",
          "rawvideo",
          "-pix_fmt",
          plan.pixelFormat === "bgr24" ? "bgr24" : "gray",
          "pipe:1",
        ],
        // Every decoded frame, unsampled: a framecrc line each (of the wrapped frame, so nothing is computed per pixel).
        ...["-map", "0:v:0", "-fps_mode", "passthrough", "-c:v", "wrapped_avframe", "-f", "framecrc", "pipe:2"],
      ],
      {
        stdin: new Blob(segments.map((s) => videoPayload(s.bytes).payload)),
        stdout: "pipe",
        stderr: "pipe",
        timeout: deadline.remainingMs("ffmpeg decode"),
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
        throw new ReadTimedOut(`ffmpeg decode was killed (deadline ${new Date(deadline.atMs).toISOString()})`);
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
