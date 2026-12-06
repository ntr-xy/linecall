// A blind hand count of one window (packages/engine/HANDCOUNT.md): the truth file scripts/score.ts scores against.
//
// Each counted vehicle is recorded by its anchor row: the source frame (counted from the first frame of the first
// segment of the window's tracking range, as the engine counts frames) at which its anchor, the bottom edge of its box,
// is on the counting line. Its time from window start is derived, never written: the footage's first PDT and frame rate
// fix it, through the engine's own frame clock (frame-clock.ts).

import { z } from "zod";
import { frameTimeMs as clockTimeMs } from "./frame-clock";
import type { TruthEvent } from "./replay";
import { parseRfc3339Ms } from "./time";

const nat = z.int().min(0);
const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/);

/** How a vehicle's anchor row was read (HANDCOUNT.md): `seen` on the line, `estimated` from motion while the lowest
 * edge was hidden, `unplaced` (a best estimate, reported beside the score). */
const Anchor = z.enum(["seen", "estimated", "unplaced"]);

const vehicle = {
  frame: nat,
  /** +1 down (toward the camera, or as the feed's lane rule says), −1 up; by the vehicle's lane. */
  dir: z.union([z.literal(1), z.literal(-1)]),
  class: z.enum(["car", "bus", "truck"]),
  lane: z.string().min(1),
  note: z.string(),
};

const counted = {
  /** The window: its feed (the primary template's name) and its start (RFC 3339, a whole second). */
  window: z.strictObject({ feed: z.string().regex(/^[a-z0-9-]+$/), start: z.string() }),
  /** The footage counted: the video, the PDT of its first segment (frame 0) and its frame rate. */
  footage: z.strictObject({ video: z.string().min(1), firstPdtMs: nat, fps: z.int().min(1) }),
  /** The slit-scan images counted (scripts/slitscan.ts), by file name and sha256. */
  slitscans: z.array(z.strictObject({ file: z.string().min(1), sha256: sha256Hex })).min(1),
  /** Edge (±0.3 s) and unclear-blob adjudications, made on the frames before any engine output was seen. */
  adjudications: z.array(z.string()),
};

/**
 * A truth file under the procedure as amended on 2026-12-06 (hidden anchors): `"version": 2`, and every vehicle, in
 * frame order, with its anchor row in [0, 60 s) of the window and how that row was read.
 */
const HandCountV2 = z.strictObject({
  version: z.literal(2),
  ...counted,
  vehicles: z.array(z.strictObject({ ...vehicle, anchor: Anchor })),
});

/**
 * A truth file written before the amendment (no `version`): its vehicles have no `anchor` (one is refused, so a file
 * of the amended procedure cannot be read as this by leaving out its version); every row was read as on the line, so
 * each reads as `seen`.
 */
const HandCountV1 = z.strictObject({ ...counted, vehicles: z.array(z.strictObject(vehicle)) }).transform((h) => ({
  ...h,
  version: 1 as const,
  vehicles: h.vehicles.map((v) => ({ ...v, anchor: "seen" as const })),
}));

/** A truth file, of either version: what the scorer reads (anchors always present). */
export const HandCount = z.union([HandCountV2, HandCountV1]);
export type HandCount = z.output<typeof HandCount>;

/** The time (ms from window start) of a source frame of the footage, as the engine times that frame. */
export function frameTimeMs(h: HandCount, frame: number): number {
  return clockTimeMs({ offsetMs: h.footage.firstPdtMs - parseRfc3339Ms(h.window.start), fps: h.footage.fps }, frame);
}

/**
 * How the hand count's anchor rows were read, reported beside the score: the tally of each kind, and the vehicles
 * whose row was estimated or unplaced, by time and direction.
 */
export function anchorsOf(h: HandCount): string {
  const kinds = ["seen", "estimated", "unplaced"] as const;
  return `anchors: ${kinds
    .map((k) => {
      const of = h.vehicles.filter((v) => v.anchor === k);
      const at = of.map((v) => `${(frameTimeMs(h, v.frame) / 1000).toFixed(2)} s ${v.dir > 0 ? "down" : "up"}`);
      return `${of.length} ${k}${k === "seen" || at.length === 0 ? "" : ` (${at.join(", ")})`}`;
    })
    .join(", ")}`;
}

/** The hand count's crossings as the scorer takes them. */
export const truthEvents = (h: HandCount): TruthEvent[] =>
  h.vehicles.map((v) => ({ tMs: frameTimeMs(h, v.frame), dir: v.dir }));
