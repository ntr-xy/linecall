// A signed reading's view check, in words a player reads on the receipt. The rule (what matches) is core's
// identityMatches and aimMatches; this only says each result plainly, with the numbers behind it.
//
// Units, from the reading: the identity score and its threshold are milli (0..1000, a scene fingerprint's overlap with
// the pinned camera's, the median of five frames of the window); the aim's shift is in cells of a 160x90 grid of the
// frame, its scale change in permille, its roll in permille of a tangent (1000 x tan of the angle).
import { aimMatches, identityMatches, type ViewResult } from "@parallax/core";

/** One of the two checks: did it pass, its verdict in a few words, and the numbers behind it (each a short phrase). */
export type ViewCheckLine = { pass: boolean; verdict: string; numbers: string[] };
export type ViewCheckWords = { camera: ViewCheckLine; aim: ViewCheckLine };

const MINUS = "−";
const signed = (n: number, digits: number): string =>
  `${n < 0 ? MINUS : n > 0 ? "+" : ""}${Math.abs(n).toFixed(digits)}`;
const percentOfMilli = (milli: number): string => `${(milli / 10).toFixed(1)}%`;
const degreesOfTangentPermille = (permille: number): number => (Math.atan(permille / 1000) * 180) / Math.PI;

export function viewCheckWords(view: ViewResult): ViewCheckWords {
  const { identity, aim } = view;
  const camera: ViewCheckLine = {
    pass: identityMatches(identity),
    verdict: identityMatches(identity) ? "the pinned camera" : "not the pinned camera",
    numbers: [
      `scene match ${percentOfMilli(identity.score)}`,
      `needs ${percentOfMilli(identity.threshold)}`,
      `${(Math.abs(identity.score - identity.threshold) / 10).toFixed(1)} points ` +
        (identityMatches(identity) ? "to spare" : "short"),
    ],
  };
  if (!aim.measured)
    return {
      camera,
      aim: {
        pass: false,
        verdict: "could not be measured",
        numbers: ["too little of the scene lined up to measure it", "that counts as a miss"],
      },
    };
  return {
    camera,
    aim: {
      pass: aimMatches(aim),
      verdict: aimMatches(aim) ? "pointed as pinned" : "moved off the pinned view",
      numbers: [
        `shift ${signed(aim.tx, 0)}, ${signed(aim.ty, 0)} of ${aim.maxShift}`,
        `zoom ${signed(aim.scale / 10, 1)}% of ${(aim.maxScale / 10).toFixed(1)}%`,
        `roll ${signed(degreesOfTangentPermille(aim.roll), 1)}° of ${degreesOfTangentPermille(aim.maxRoll).toFixed(1)}°`,
      ],
    },
  };
}
