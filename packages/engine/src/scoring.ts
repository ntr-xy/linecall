// What scripts/score.ts scores, and what it refuses (TRACKER-DECISIONS.md, the scorer as amended on 2026-12-05): the
// manifest of windows, and the checks that make each window either scored or a reported exclusion. Pure: score.ts
// reads the files and prints; every refusal here is a ScoreRefusal, before anything is scored.

import { checkReading, ReadingV2, type EncodedSpec, type Reading, type ViewResult } from "@parallax/core";
import { z } from "zod";
import { truthEvents, type HandCount } from "./handcount";
import { dumpIssues, type Dump, type TruthEvent } from "./replay";
import { parseRfc3339Ms } from "./time";

/** The feeds scored: each the name of its primary template in the lock (calibration/spec-templates.json). */
export const FEEDS = ["tokyo-yasukuni", "jackson-town-square"] as const;

export class ScoreRefusal extends Error {
  override name = "ScoreRefusal";
}
const refuse = (why: string): never => {
  throw new ScoreRefusal(why);
};

/** A window: the engine's Reading of it, its dump (none for a feed failure) and its truth. */
const ManifestWindow = z.strictObject({
  name: z.string().regex(/^[A-Za-z0-9._-]+$/),
  feed: z.enum(FEEDS),
  start: z.string(),
  reading: z.string().min(1),
  dump: z.string().min(1).nullable(),
  truth: z.string().min(1),
});
export const Manifest = z.strictObject({
  lock: z.string().min(1),
  windows: z
    .array(ManifestWindow)
    .min(1)
    .refine((ws) => new Set(ws.map((w) => w.name)).size === ws.length, "window names must be distinct"),
});
export type Manifest = z.infer<typeof Manifest>;
export type ManifestWindow = z.infer<typeof ManifestWindow>;

export type Admitted =
  | {
      kind: "scored";
      name: string;
      spec: EncodedSpec;
      reading: Reading & { view: ViewResult };
      dump: Dump;
      truth: TruthEvent[];
    }
  | { kind: "excluded"; name: string; why: string };

/**
 * One window, scored or excluded, or refused. The truth must be of the window, its vehicles inside it, and of the
 * reading's video. A feed failure (missing_segments, feed_down) has no dump and is excluded. Every other reading
 * follows the feed's spec (checkReading), is of the window's start, has a dump that is the count of that very reading
 * (dumpIssues), and the truth counted the dump's footage (first PDT and fps, so frames are the same).
 */
export function admitWindow(
  w: ManifestWindow,
  spec: EncodedSpec,
  files: { reading: unknown; truth: HandCount; dump: Dump | null },
  engineVersion: string,
): Admitted {
  const startMs = parseRfc3339Ms(w.start);
  const hand = files.truth;
  if (hand.window.feed !== w.feed || parseRfc3339Ms(hand.window.start) !== startMs)
    refuse(`${w.name}: its hand count is of ${hand.window.feed} ${hand.window.start}`);
  const truth = truthEvents(hand);
  if (truth.some((e) => e.tMs < 0 || e.tMs >= spec.spec.window.lengthS * 1000))
    refuse(`${w.name}: its hand count lists a vehicle whose anchor row is outside the window`);

  const reading = ReadingV2.parse(files.reading);
  if (reading.window.startMs !== startMs)
    refuse(`${w.name}: its reading is of ${reading.window.startMs}, not ${w.start}`);
  if (hand.footage.video !== reading.source.id) refuse(`${w.name}: its hand count is of video ${hand.footage.video}`);
  try {
    checkReading(reading, spec, reading.source);
  } catch (e) {
    refuse(`${w.name}: its reading does not follow ${w.feed}'s spec ${spec.hash}: ${(e as Error).message}`);
  }
  if (reading.status === "missing_segments" || reading.status === "feed_down") {
    if (files.dump !== null) refuse(`${w.name}: a ${reading.status} reading has no footage, so no dump`);
    return { kind: "excluded", name: w.name, why: `${reading.status} (a feed failure)` };
  }
  const dump = files.dump ?? refuse(`${w.name}: a ${reading.status} reading needs its dump`);
  const issues = dumpIssues(dump.header, reading, spec, engineVersion);
  if (issues.length) refuse(`${w.name}: its dump cannot be scored: ${issues.join("; ")}`);
  if (hand.footage.firstPdtMs !== dump.header.firstPdtMs || hand.footage.fps !== dump.header.fps)
    refuse(`${w.name}: its hand count's footage (first PDT, fps) is not its dump's: frames would not be the same`);
  return { kind: "scored", name: w.name, spec, reading, dump, truth };
}
