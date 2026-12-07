import { describe, expect, test } from "bun:test";
import type { ViewResult } from "@parallax/core";
import { viewCheckWords } from "./view";

const tolerance = { maxShift: 2, maxScale: 34, maxRoll: 34 };
const view = (
  score: number,
  aim: Partial<{ tx: number; ty: number; scale: number; roll: number }> | null,
): ViewResult => ({
  identity: { kind: "sobel_orientation_v1", score, threshold: 778 },
  aim:
    aim === null
      ? { kind: "edge_alignment_v1", measured: false, ...tolerance }
      : { kind: "edge_alignment_v1", measured: true, tx: 0, ty: 0, scale: 0, roll: 0, ...aim, ...tolerance },
});

describe("viewCheckWords", () => {
  test("a matching view: the pinned camera, pointed as pinned, with its numbers against the allowed", () => {
    expect(viewCheckWords(view(910, { tx: 0, ty: 1, scale: 2, roll: -17 }))).toEqual({
      camera: {
        pass: true,
        verdict: "the pinned camera",
        numbers: ["scene match 91.0%", "needs 77.8%", "13.2 points to spare"],
      },
      aim: {
        pass: true,
        verdict: "pointed as pinned",
        numbers: ["shift 0, +1 of 2", "zoom +0.2% of 3.4%", "roll −1.0° of 1.9°"],
      },
    });
  });

  test("each check says which way it failed, and an unmeasured aim is a miss", () => {
    const words = viewCheckWords(view(777, null));
    expect(words.camera).toEqual({
      pass: false,
      verdict: "not the pinned camera",
      numbers: ["scene match 77.7%", "needs 77.8%", "0.1 points short"],
    });
    expect(words.aim).toMatchObject({ pass: false, verdict: "could not be measured" });
    expect(viewCheckWords(view(778, { tx: 3 })).aim).toMatchObject({
      pass: false,
      verdict: "moved off the pinned view",
    });
  });
});
