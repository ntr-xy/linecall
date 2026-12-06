// Source frame to window time, defined once: the engine times its crossings with it (line-crossing.ts), the hand count
// times its anchor rows with it (handcount.ts), and the slit-scan tool lays out its rows with it (scripts/slitscan.ts),
// so a vehicle at a given source frame has the same window time in the truth as in a count.
//
// Frame k of the window's footage (k counted from the first frame of its first segment) is at window time
// offsetMs + k · 1000 / fps, offsetMs being the first segment's PDT minus the window start (≤ 0 when there is
// preroll). Times are whole ms, floored (towards −∞, also before the window start), in exact integer arithmetic.

import type { FrameClock } from "./pipeline";

/** An exact frame position num / den (den > 0): a source frame, or an interpolated crossing between two. */
export type FramePos = { num: bigint; den: bigint };

type Clock = Pick<FrameClock, "offsetMs" | "fps">;

/** floor(offsetMs + f · 1000 / fps): the window time (ms) of a frame position, or of a whole frame. */
export function frameTimeMs(clock: Clock, f: FramePos | number): number {
  const { num, den } = typeof f === "number" ? { num: BigInt(f), den: 1n } : f;
  const fps = BigInt(clock.fps);
  const n = BigInt(clock.offsetMs) * fps * den + num * 1000n;
  const d = fps * den;
  const q = n / d;
  return Number(n % d !== 0n && n < 0n ? q - 1n : q);
}

/** The first whole frame whose window time (frameTimeMs) is at or after tMs: ceil((tMs − offsetMs) · fps / 1000). */
export function firstFrameAtMs(clock: Clock, tMs: number): number {
  const n = BigInt(tMs - clock.offsetMs) * BigInt(clock.fps);
  const q = n / 1000n;
  return Number(n % 1000n !== 0n && n > 0n ? q + 1n : q);
}
