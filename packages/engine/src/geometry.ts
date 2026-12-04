// Frame geometry in integers. Coordinates are 1e-4 of the frame dimension (the spec's frame units); pixel crops are
// derived from them by exact rational rounding (half up), so every engine computes the same crop and scale.

import type { Spec } from "@parallax/core";

export const FRAME_UNITS = 10_000;

/** [x1, y1, x2, y2] in frame units. May reach slightly outside [0, FRAME_UNITS] (a detector box at the edge). */
export type Box = readonly [number, number, number, number];

export type PixelRect = { x: number; y: number; w: number; h: number };

/**
 * How the detector sees a frame: the ROI cropped in frame pixels, scaled (aspect kept) to fit the network input,
 * placed top-left and padded to the input size.
 */
export type Viewport = {
  frame: { w: number; h: number };
  crop: PixelRect;
  scaled: { w: number; h: number };
  input: { w: number; h: number };
};

/** round(n / d) for integers n ≥ 0, d > 0, halves up. */
export const divRound = (n: number, d: number) => Math.floor((2 * n + d) / (2 * d));

export function viewport(spec: Spec): Viewport {
  const { width: W, height: H } = spec.source.rung;
  const [x0, y0, x1, y1] = spec.detector.roi;
  const [inW, inH] = spec.detector.input;
  const crop = {
    x: divRound(x0 * W, FRAME_UNITS),
    y: divRound(y0 * H, FRAME_UNITS),
    w: divRound((x1 - x0) * W, FRAME_UNITS),
    h: divRound((y1 - y0) * H, FRAME_UNITS),
  };
  if (crop.w <= 0 || crop.h <= 0 || crop.x + crop.w > W || crop.y + crop.h > H)
    throw new Error(`roi ${spec.detector.roi} gives crop ${JSON.stringify(crop)} outside a ${W}x${H} frame`);
  // Width-limited iff inW / crop.w <= inH / crop.h.
  const scaled =
    inW * crop.h <= inH * crop.w
      ? { w: inW, h: divRound(crop.h * inW, crop.w) }
      : { w: divRound(crop.w * inH, crop.h), h: inH };
  return { frame: { w: W, h: H }, crop, scaled, input: { w: inW, h: inH } };
}

const area = (b: Box) => (b[2] - b[0]) * (b[3] - b[1]);
function intersection(a: Box, b: Box): number {
  const w = Math.min(a[2], b[2]) - Math.max(a[0], b[0]);
  const h = Math.min(a[3], b[3]) - Math.max(a[1], b[1]);
  return w > 0 && h > 0 ? w * h : 0;
}

/** IoU as an exact fraction { num, den } (den 0 iff both boxes are empty). */
export function iou(a: Box, b: Box): { num: number; den: number } {
  const inter = intersection(a, b);
  return { num: inter, den: area(a) + area(b) - inter };
}

/** IoU ≥ milli / 1000, exactly. */
export function iouAtLeast(a: Box, b: Box, milli: number): boolean {
  const { num, den } = iou(a, b);
  return den > 0 && 1000 * num >= milli * den;
}

/** IoU > milli / 1000, exactly. */
export function iouAbove(a: Box, b: Box, milli: number): boolean {
  const { num, den } = iou(a, b);
  return den > 0 && 1000 * num > milli * den;
}

/** The fraction of the smaller box's area inside the other, exactly ({ num, den }; den 0 iff a box is empty). */
export function containment(a: Box, b: Box): { num: number; den: number } {
  return { num: intersection(a, b), den: Math.min(area(a), area(b)) };
}

/** At least milli / 1000 of the smaller box's area lies inside the other box. */
export function containedAtLeast(a: Box, b: Box, milli: number): boolean {
  const smaller = Math.min(area(a), area(b));
  return smaller > 0 && 1000 * intersection(a, b) >= milli * smaller;
}

/** More than milli / 1000 of the smaller box's area lies inside the other box. */
export function containedAbove(a: Box, b: Box, milli: number): boolean {
  const smaller = Math.min(area(a), area(b));
  return smaller > 0 && 1000 * intersection(a, b) > milli * smaller;
}

/** Compare two exact fractions with non-negative numerators and positive denominators. */
export const compareFractions = (a: { num: number; den: number }, b: { num: number; den: number }) => {
  const l = BigInt(a.num) * BigInt(b.den);
  const r = BigInt(b.num) * BigInt(a.den);
  return l < r ? -1 : l > r ? 1 : 0;
};
