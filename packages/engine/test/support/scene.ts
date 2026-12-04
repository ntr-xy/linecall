// A street-like synthetic scene for the view kinds' tests: 400 random rectangles of random levels on grey, 1280×720,
// from a fixed seed.

import { xorshift32 } from "../../src/view-calibration";

export const SCENE_W = 1280;
export const SCENE_H = 720;

export function scene(seed: number): Uint8Array {
  const [W, H] = [SCENE_W, SCENE_H];
  const next = xorshift32(seed);
  const p = new Uint8Array(W * H).fill(96);
  for (let k = 0; k < 400; k++) {
    const [w, h] = [16 + (next() % 144), 16 + (next() % 144)];
    const [x0, y0, v] = [next() % W, next() % H, next() >>> 24];
    for (let y = y0; y < Math.min(H, y0 + h); y++) p.fill(v, y * W + x0, y * W + Math.min(W, x0 + w));
  }
  return p;
}
