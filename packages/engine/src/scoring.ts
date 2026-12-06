// What scripts/score.ts scores, and what it refuses (TRACKER-DECISIONS.md, the scorer as amended on 2026-12-05 and on
// 2026-12-06, and the view calibration protocol amended after the provisional run of 6 Dec: a feed not shipped): the manifest of windows, the committed held-out declaration and its pins, and the checks that make each
// window either scored or a reported exclusion. Pure: score.ts reads the files and prints; every refusal here is a
// ScoreRefusal, before anything is scored.

import {
  checkReading,
  ReadingV2,
  SourceLocatorJson,
  type EncodedSpec,
  type Reading,
  type ViewResult,
} from "@parallax/core";
import { join } from "node:path";
import { z } from "zod";
import { truthEvents, type HandCount } from "./handcount";
import { dumpIssues, type Dump, type TruthEvent } from "./replay";
import { parseRfc3339Ms } from "./time";

/** The committed held-out declaration (HeldOutDeclaration): fixed, never an argument. */
export const HELD_OUT_FILE = join(import.meta.dir, "../handcounts/held-out.json");

/** The feeds scored: each the name of its primary template in the lock (calibration/spec-templates.json). */
export const FEEDS = ["tokyo-yasukuni", "jackson-town-square"] as const;

export class ScoreRefusal extends Error {
  override name = "ScoreRefusal";
}
const refuse = (why: string): never => {
  throw new ScoreRefusal(why);
};

const nat = z.int().min(0);
const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/);
const feed = z.enum(FEEDS);

/** A window's identity: its feed and its start instant (two spellings of one instant are one window). */
const keyOf = (w: { feed: string; start: string }) => `${w.feed} ${parseRfc3339Ms(w.start)}`;
const distinctWindows = (ws: readonly { feed: string; start: string }[]) => new Set(ws.map(keyOf)).size === ws.length;

/** A window with footage or a feed failure: the engine's outcome for it, its dump (none for a failure) and its truth. */
const ReadWindow = z.strictObject({
  name: z.string().regex(/^[A-Za-z0-9._-]+$/),
  feed,
  start: z.string(),
  reading: z.string().min(1),
  dump: z.string().min(1).nullable(),
  truth: z.string().min(1),
});
/** A window whose capture failed outright: nothing was counted or read. Only a held-out window declared so. */
const FailedWindow = z.strictObject({
  name: z.string().regex(/^[A-Za-z0-9._-]+$/),
  feed,
  start: z.string(),
  capture: z.literal("failed"),
});
/** A window of a feed not shipped (its camera got no view): never counted. Only a held-out window of a declared one. */
const UnshippedWindow = z.strictObject({
  name: z.string().regex(/^[A-Za-z0-9._-]+$/),
  feed,
  start: z.string(),
  shipped: z.literal(false),
});
export const Manifest = z.strictObject({
  lock: z.string().min(1),
  windows: z
    .array(z.union([ReadWindow, FailedWindow, UnshippedWindow]))
    .min(1)
    .refine((ws) => new Set(ws.map((w) => w.name)).size === ws.length, "window names must be distinct")
    .refine(distinctWindows, "a window (feed and start) is listed once"),
});
export type Manifest = z.infer<typeof Manifest>;
export type ManifestWindow = Manifest["windows"][number];

/**
 * The held-out set, committed before any held-out truth exists (packages/engine/handcounts/held-out.json): every
 * held-out window by feed and start, and the slots that pin what is scored on it. `truthSha256` is filled in the
 * commit that adds the truth files; `captureFailed` instead, with why, for a window whose capture failed outright (it
 * has no footage, so no truth); `lock` and `unshipped` at the freeze: `unshipped` lists each feed not shipped because
 * its camera got no view in the final calibration, with why (empty if every feed ships), and every held-out window of
 * such a feed is excluded as "feed not shipped (no view)", never counted. Until a slot is filled, scoring is refused.
 */
export const HeldOutDeclaration = z.strictObject({
  lock: z.strictObject({ path: z.string().min(1), sha256: sha256Hex }).nullable(),
  unshipped: z
    .array(z.strictObject({ feed, why: z.string().min(1) }))
    .refine((us) => new Set(us.map((u) => u.feed)).size === us.length, "a feed is declared unshipped once")
    .nullable(),
  windows: z
    .array(
      z
        .strictObject({
          feed,
          start: z.string(),
          truthSha256: sha256Hex.nullable(),
          captureFailed: z.string().min(1).nullable(),
        })
        .refine((w) => w.truthSha256 === null || w.captureFailed === null, "a window with a truth file was captured"),
    )
    .min(1)
    .refine(distinctWindows, "a window (feed and start) is declared once"),
});
export type HeldOutDeclaration = z.infer<typeof HeldOutDeclaration>;
export type DeclaredWindow = HeldOutDeclaration["windows"][number];
/** A held-out window's declared entry, and why its feed is not shipped (null if it is). */
export type PinnedWindow = DeclaredWindow & { unshipped: string | null };

/**
 * The held-out pins. Null when no manifest window is a declared held-out window: dev scoring, unpinned. Otherwise
 * refused unless the manifest lists exactly the declared set, its lock is the declared one (path, and sha256 of its
 * bytes), the unshipped feeds are recorded and are exactly the feeds the verified lock leaves unbuilt (its
 * `unshipped` templates that are feeds, which the lock derives from the final report), a window is listed as not
 * shipped iff its feed is declared unshipped (no
 * truth file, no other slot then matters), every other truth file's sha256 is the declared one, and a window is
 * listed as a failed capture iff the declaration records it so; an unfilled slot is refused. Returns each window's
 * declared entry, by name.
 */
export function heldOutPins(
  manifest: Manifest,
  declaration: HeldOutDeclaration,
  lock: { sha256: string; unshipped: readonly string[] },
  truthSha256: ReadonlyMap<string, string>,
): Map<string, PinnedWindow> | null {
  const declared = new Map(declaration.windows.map((d) => [keyOf(d), d]));
  const held = manifest.windows.filter((w) => declared.has(keyOf(w)));
  if (held.length === 0) return null;
  const others = manifest.windows.filter((w) => !declared.has(keyOf(w)));
  if (others.length)
    refuse(
      `the held-out set is scored alone: ${others.map((w) => `${w.name} (${w.feed} ${w.start})`).join(", ")} is not declared held-out`,
    );
  const listed = new Set(held.map(keyOf));
  const missing = declaration.windows.filter((d) => !listed.has(keyOf(d)));
  if (missing.length)
    refuse(
      `the manifest leaves out declared held-out windows: ${missing.map((d) => `${d.feed} ${d.start}`).join(", ")}`,
    );
  const pinned = declaration.lock ?? refuse("the held-out lock is not yet recorded in the declaration (the freeze)");
  if (manifest.lock !== pinned.path || lock.sha256 !== pinned.sha256)
    refuse(
      `the lock ${manifest.lock} (sha256 ${lock.sha256}) is not the declared ${pinned.path} (sha256 ${pinned.sha256})`,
    );
  const unshipped =
    declaration.unshipped ?? refuse("the unshipped feeds are not yet recorded in the declaration (the freeze)");
  const declaredOff = unshipped.map((u) => u.feed).sort();
  const lockOff = lock.unshipped.filter((n) => (FEEDS as readonly string[]).includes(n)).sort();
  if (!Bun.deepEquals(declaredOff, lockOff))
    refuse(
      `the declaration's unshipped feeds (${declaredOff.join(", ") || "none"}) are not the lock's feeds without a view ` +
        `(${lockOff.join(", ") || "none"})`,
    );
  const pins = new Map<string, PinnedWindow>();
  for (const w of held) {
    const d = declared.get(keyOf(w))!;
    const notShipped = unshipped.find((u) => u.feed === w.feed)?.why ?? null;
    if (notShipped !== null || "shipped" in w) {
      if (notShipped === null)
        refuse(`${w.name}: listed as not shipped, but the declaration does not record ${w.feed} unshipped`);
      if (!("shipped" in w))
        refuse(`${w.name}: ${w.feed} is not shipped (${notShipped}): its windows are excluded, never counted`);
      pins.set(w.name, { ...d, unshipped: notShipped });
      continue;
    }
    if (d.captureFailed !== null) {
      if (!("capture" in w))
        refuse(
          `${w.name}: the declaration records its capture as failed (${d.captureFailed}): nothing to read or score`,
        );
    } else {
      if ("capture" in w) refuse(`${w.name}: listed as a failed capture, which the declaration does not record`);
      if (d.truthSha256 === null) refuse(`${w.name}: its truth file's sha256 is not yet recorded in the declaration`);
      const sha = truthSha256.get(w.name);
      if (sha !== d.truthSha256)
        refuse(`${w.name}: its truth file has sha256 ${sha}, the declaration ${d.truthSha256}`);
    }
    pins.set(w.name, { ...d, unshipped: null });
  }
  return pins;
}

/**
 * What dump-detections.ts writes in place of a Reading when the capture cannot provide the window (DirectorySource's
 * CaptureIncomplete). That is a local problem, never a statement about the feed, so it is no Reading; but the window
 * is not dropped either: it is a reported exclusion, counted against the protocol's minimums.
 */
export const UnreadCapture = z.strictObject({
  capture: z.literal("incomplete"),
  source: SourceLocatorJson,
  startMs: nat,
  reason: z.string().min(1),
});
export type UnreadCapture = z.infer<typeof UnreadCapture>;

/** The engine's outcome for a window, as `reading` in the manifest names it. */
const Outcome = z.union([UnreadCapture, ReadingV2]);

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
 * One window, scored or excluded, or refused. A window of a feed not shipped is excluded only as declared (`declared`,
 * the window's held-out pin if any), and needs no spec (`spec` undefined: its feed has none) or truth; a failed capture
 * is excluded only as declared; a held-out window with a hand count is never excluded by its outcome (it was counted from
 * its whole capture), and its hand count is version 2. Otherwise the truth must be of the window, its vehicles inside it, and of the outcome's
 * video. An unread capture, or a feed failure (missing_segments, feed_down), has no dump and is excluded. Every other
 * reading follows the feed's spec (checkReading), is of the window's start, has a dump that is the count of that very
 * reading (dumpIssues), and the truth counted the dump's footage (first PDT and fps, so frames are the same).
 */
export function admitWindow(
  w: ManifestWindow,
  spec: EncodedSpec | undefined,
  files: { outcome: unknown; truth: HandCount | null; dump: Dump | null },
  declared: PinnedWindow | undefined,
  engineVersion: string,
): Admitted {
  if ("shipped" in w) {
    if (!declared?.unshipped)
      return refuse(`${w.name}: a window is excluded as not shipped only as the held-out declaration records its feed`);
    return { kind: "excluded", name: w.name, why: `feed not shipped (no view): ${declared.unshipped} (declared)` };
  }
  if (declared?.unshipped) return refuse(`${w.name}: ${w.feed} is not shipped: its windows are never counted`);
  if (spec === undefined) return refuse(`${w.name}: the lock has no feed ${w.feed}`);
  if ("capture" in w) {
    if (!declared?.captureFailed)
      return refuse(`${w.name}: a failed capture is excluded only as the held-out declaration records it`);
    return { kind: "excluded", name: w.name, why: `capture failed: ${declared.captureFailed} (declared)` };
  }
  const startMs = parseRfc3339Ms(w.start);
  const hand = files.truth ?? refuse(`${w.name}: no hand count`);
  // A held-out hand count is written under the amended procedure: a version 1 file would report its anchors as seen.
  if (declared && hand.version !== 2)
    refuse(`${w.name}: a held-out hand count is version 2 (HANDCOUNT.md as amended), not version ${hand.version}`);
  if (hand.window.feed !== w.feed || parseRfc3339Ms(hand.window.start) !== startMs)
    refuse(`${w.name}: its hand count is of ${hand.window.feed} ${hand.window.start}`);
  const truth = truthEvents(hand);
  if (truth.some((e) => e.tMs < 0 || e.tMs >= spec.spec.window.lengthS * 1000))
    refuse(`${w.name}: its hand count lists a vehicle whose anchor row is outside the window`);

  const outcome = Outcome.parse(files.outcome);
  const startOf = "capture" in outcome ? outcome.startMs : outcome.window.startMs;
  if (startOf !== startMs) refuse(`${w.name}: its reading is of ${startOf}, not ${w.start}`);
  if (hand.footage.video !== outcome.source.id) refuse(`${w.name}: its hand count is of video ${hand.footage.video}`);
  // A held-out window with a hand count was counted from slit-scans of every segment of its capture, each validated
  // as the engine validates it (scripts/slitscan.ts): its capture is readable and its footage is there. It is never
  // excluded by an outcome the manifest names; only a capture the declaration records as failed is (above).
  if (declared && ("capture" in outcome || outcome.status === "missing_segments" || outcome.status === "feed_down"))
    refuse(
      `${w.name}: a held-out window was hand-counted from its whole capture, so it is never excluded as ${"capture" in outcome ? "an unread capture" : `a ${outcome.status} reading`}`,
    );
  if ("capture" in outcome) {
    if (files.dump !== null) refuse(`${w.name}: an unread capture has no dump`);
    return { kind: "excluded", name: w.name, why: `capture incomplete: ${outcome.reason}` };
  }
  const reading = outcome;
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
