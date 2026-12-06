// The frame clock (src/frame-clock.ts): the one source-frame → window-time rule the engine's counts, the hand count's
// anchor rows and the slit-scan's rows share. Checked against exact integer floor division, before and after the
// window start, and with its inverse.

import { describe, expect, test } from "bun:test";
import { firstFrameAtMs, frameTimeMs } from "../src/frame-clock";

/** floor(n / d) for integers, d > 0, exactly. */
const floorDiv = (n: number, d: number) => (n - (((n % d) + d) % d)) / d;

describe("frameTimeMs", () => {
  test("a whole frame: floor(offsetMs + frame · 1000 / fps), also before the window start", () => {
    for (const fps of [25, 30, 60])
      for (const offsetMs of [-9563, -5000, -4634, -1, 0, 7, 333])
        for (let frame = 0; frame < 400; frame++)
          expect(frameTimeMs({ offsetMs, fps }, frame), `${offsetMs} ${fps} ${frame}`).toBe(
            floorDiv(offsetMs * fps + frame * 1000, fps),
          );
  });

  test("an interpolated position num / den: the same rule on the exact rational", () => {
    for (const offsetMs of [-9563, -4634, 0, 333])
      for (const den of [1, 2, 7, 1000])
        for (let num = 0; num < 300 * den; num += 13)
          expect(frameTimeMs({ offsetMs, fps: 30 }, { num: BigInt(num), den: BigInt(den) })).toBe(
            floorDiv(offsetMs * 30 * den + num * 1000, 30 * den),
          );
  });

  test("pinned: the Jackson dev window's clock (first PDT 9.563 s before the start, 30 fps)", () => {
    const clock = { offsetMs: -9563, fps: 30 };
    // −9563, −9529.67, −9496.33, −9463, and the five vehicles' anchor rows (HANDCOUNT.md, the dev truth file).
    expect([0, 1, 2, 3].map((f) => frameTimeMs(clock, f))).toEqual([-9563, -9530, -9497, -9463]);
    expect([347, 393, 441, 521, 619].map((f) => frameTimeMs(clock, f))).toEqual([2003, 3537, 5137, 7803, 11070]);
  });
});

test("firstFrameAtMs is the first frame whose time is at or after t", () => {
  for (const fps of [25, 30])
    for (const offsetMs of [-9563, -4634, 0, 333])
      for (let t = -10_000; t < 2000; t += 7) {
        const clock = { offsetMs, fps };
        const f = firstFrameAtMs(clock, t);
        expect(frameTimeMs(clock, f), `${offsetMs} ${fps} ${t}`).toBeGreaterThanOrEqual(t);
        expect(frameTimeMs(clock, f - 1), `${offsetMs} ${fps} ${t}`).toBeLessThan(t);
      }
});
