// The decoder stage: the pinned ffmpeg turns a window's segments into raw frames for one FramePlan.
//
// Decoding is single-threaded, bit-exact and SIMD-free (`-cpuflags 0`), and reads the segments' bytes on stdin, so no
// file layout is involved. SIMD must be off: with only the bitexact flags, ffmpeg 9.0.2 on arm64 produces different
// pixels with SIMD on than off (measured on the Tokyo window 1 capture), and SIMD code differs between CPU families,
// while the C path is the same everywhere. The engine refuses to run unless ffmpeg's major.minor equals the spec's.
//
// The decoder is paced by its consumer (the detector reads frames as it goes), so its deadline is generous; it is
// killed as soon as the consumer stops early or throws.

/** Default bound on one window's decode, consumer time included (detection of a window takes minutes under load). */
export const DECODE_DEADLINE_MS = 30 * 60_000;

import type { Spec } from "@parallax/core";
import { EngineRefusal, ReadTimedOut } from "./errors";
import { runTool, ToolFailure } from "./proc";
import type { Decoder, Frame, FramePlan } from "./pipeline";
import type { FetchedSegment } from "./segment";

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

export class FfmpegDecoder implements Decoder {
  private constructor(
    readonly version: string,
    /** libswscale flags: the scaler, then its modifier flags. */
    private readonly swsFlags: string,
    private readonly bin: string,
    private readonly deadlineMs: number,
  ) {}

  /** Refuses (EngineRefusal) unless ffmpeg's major.minor is the spec's. */
  static async create(
    decode: Spec["decode"],
    opts: { bin?: string; deadlineMs?: number } = {},
  ): Promise<FfmpegDecoder> {
    const bin = opts.bin ?? "ffmpeg";
    const version = await toolVersion(bin);
    if (majorMinor(version) !== decode.ffmpeg)
      throw new EngineRefusal(`ffmpeg ${version} does not match the spec's ffmpeg ${decode.ffmpeg}`);
    return new FfmpegDecoder(
      version,
      [decode.scaler, ...decode.scalerFlags].join("+"),
      bin,
      opts.deadlineMs ?? DECODE_DEADLINE_MS,
    );
  }

  async *frames(segments: readonly FetchedSegment[], plan: FramePlan): AsyncGenerator<Frame> {
    const { crop, scale, pad } = plan;
    const gray = pad.gray.toString(16).padStart(2, "0");
    const vf = [
      `select='not(mod(n\\,${plan.sampleEvery}))'`,
      // Convert before cropping, so an odd crop offset never lands inside a chroma-subsampled block.
      `format=${plan.pixelFormat}`,
      `crop=${crop.w}:${crop.h}:${crop.x}:${crop.y}`,
      `scale=${scale.w}:${scale.h}:flags=${this.swsFlags}`,
      `pad=${pad.w}:${pad.h}:0:0:color=0x${gray.repeat(3)}`,
    ].join(",");
    const proc = Bun.spawn(
      [
        this.bin,
        ...["-nostdin", "-v", "error", "-cpuflags", "0", "-threads", "1", "-fflags", "+bitexact"],
        ...["-f", "mpegts", "-i", "pipe:0", "-map", "0:v:0", "-vf", vf, "-fps_mode", "passthrough"],
        ...["-flags", "+bitexact", "-f", "rawvideo", "-pix_fmt", plan.pixelFormat, "pipe:1"],
      ],
      {
        stdin: new Blob(segments.map((s) => s.bytes)),
        stdout: "pipe",
        stderr: "pipe",
        timeout: this.deadlineMs,
        killSignal: "SIGKILL",
      },
    );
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
            yield { index: k++ * plan.sampleEvery, pixels: frame };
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
      if (code !== 0) throw new Error(`ffmpeg decode failed (exit ${code}): ${(await stderr).trim()}`);
      if (filled !== 0) throw new Error(`ffmpeg output ends with a partial frame (${filled} of ${frameBytes} bytes)`);
    } finally {
      // The consumer stopped early or threw: don't leave ffmpeg running.
      if (!finished) proc.kill("SIGKILL");
    }
  }
}
