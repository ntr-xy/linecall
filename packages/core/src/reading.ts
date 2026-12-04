// Reading v1: what `parallax read` emits for one window, and what a verifier signs and publishes.
//
// Integer-only, so it canonicalizes (jcs.ts). The status is the discriminant: only an ok reading has a value and a
// metric result, so a failed reading cannot carry a count. Two layers of validation, each with one owner here:
//   ReadingV1           everything decidable from the reading alone (shape and internal consistency);
//   checkReading()      everything that needs the spec it claims to follow (pins, window, view, classes, coverage).
// revealOf() is the single place a Reading becomes the (value, evidence root, status) a verifier commits to.
// Locked by vectors/reading.json.

import { ed25519 } from "@noble/curves/ed25519.js";
import { base58 } from "@scure/base";
import { z } from "zod";
import { ascii, fromHex, sha256, toHex } from "./bytes";
import { Reveal } from "./commitment";
import { evidenceRoot } from "./evidence";
import { canonicalBytes } from "./jcs";
import { ascending, milli, nat, pos, pubkey, semver, sha256Hex, signature } from "./schema";
import type { EncodedSpec } from "./spec";
import { isFootageDerived } from "./status";
import { contiguous, covers, overlaps, trackingRange } from "./window";

export const READING_TAG = ascii("parallax/reading/v1\n");

const segment = z.strictObject({
  sq: nat,
  /** Segment start from #EXT-X-PROGRAM-DATE-TIME, ms since the Unix epoch. */
  pdtMs: nat,
  /** Segment duration from #EXTINF, ms. */
  durMs: pos,
  /** sha256 of the segment's video payload (mpegts.ts). */
  payloadHash: sha256Hex,
});
type Segment = z.infer<typeof segment>;

const engine = z.strictObject({
  version: semver,
  ort: semver,
  ffmpeg: semver,
  modelSha256: sha256Hex,
});

const viewNone = z.strictObject({ kind: z.literal("none") });
const viewSobel = z.strictObject({ kind: z.literal("sobel_orientation_v1"), score: milli, threshold: milli });
const viewResult = z.discriminatedUnion("kind", [viewNone, viewSobel]);
export type ViewResult = z.infer<typeof viewResult>;

/** The view rule, defined once: a view matches iff its score reaches the threshold. */
export const viewMatches = (v: ViewResult): boolean => v.kind === "none" || v.score >= v.threshold;

const lineCrossingResult = z.strictObject({
  kind: z.literal("line_crossing"),
  /** Every counted crossing, ordered by (tMs, track). tMs is the interpolated crossing time from window start. */
  events: z.array(z.strictObject({ tMs: nat, track: nat, dir: z.union([z.literal(1), z.literal(-1)]), cls: nat })),
});

const base = {
  schema: z.literal(1),
  specHash: sha256Hex,
  /** startMs is a whole second: windows start on the oracle's i64-seconds Round key. */
  window: z.strictObject({ startMs: nat.multipleOf(1000), lengthMs: pos }),
  /** Segments actually fetched, strictly ascending sq. */
  segments: z.array(segment),
  evidenceRoot: sha256Hex,
  engine,
};

const ok = z.strictObject({
  ...base,
  status: z.literal("ok"),
  value: nat,
  view: viewResult,
  metric: z.discriminatedUnion("kind", [lineCrossingResult]),
});
const viewMismatch = z.strictObject({ ...base, status: z.literal("view_mismatch"), view: viewSobel });
const missingSegments = z.strictObject({ ...base, status: z.literal("missing_segments") });
/** The stream could not be resolved, so nothing was fetched. */
const feedDown = z.strictObject({ ...base, status: z.literal("feed_down"), segments: z.tuple([]) });

const issue = (ctx: z.RefinementCtx, path: (string | number)[], message: string) =>
  ctx.addIssue({ code: "custom", path, message });

export const ReadingV1 = z
  .discriminatedUnion("status", [ok, viewMismatch, missingSegments, feedDown])
  .superRefine((r, ctx) => {
    if (!ascending(r.segments.map((s) => s.sq))) issue(ctx, ["segments"], "sq must be strictly ascending");
    else if (!ascending(r.segments.map((s) => s.pdtMs))) issue(ctx, ["segments"], "pdtMs must be strictly ascending");
    else {
      const root = toHex(evidenceRoot(r.segments.map((s) => ({ ...s, payloadHash: fromHex(s.payloadHash) }))));
      if (root !== r.evidenceRoot) issue(ctx, ["evidenceRoot"], "does not match segments");
    }
    switch (r.status) {
      case "ok":
        if (r.segments.length === 0) issue(ctx, ["segments"], "an ok reading needs segments");
        if (!contiguous(r.segments)) issue(ctx, ["segments"], "an ok reading's segments must be contiguous");
        if (!viewMatches(r.view)) issue(ctx, ["view"], "an ok reading's view must match");
        switch (r.metric.kind) {
          case "line_crossing":
            checkLineCrossing(r.value, r.window.lengthMs, r.metric.events, ctx);
        }
        return;
      case "view_mismatch":
        // Footage-derived like ok, so it rests on the same kind of evidence: a contiguous run of segments.
        if (r.segments.length === 0) issue(ctx, ["segments"], "a view_mismatch reading needs segments");
        if (!contiguous(r.segments)) issue(ctx, ["segments"], "a view_mismatch reading's segments must be contiguous");
        if (viewMatches(r.view)) issue(ctx, ["view"], "a view_mismatch reading's view must not match");
        return;
    }
  });

function checkLineCrossing(
  value: number,
  lengthMs: number,
  events: { tMs: number; track: number }[],
  ctx: z.RefinementCtx,
) {
  if (value !== events.length) issue(ctx, ["value"], "line_crossing value must equal the number of events");
  if (events.some((e) => e.tMs >= lengthMs)) issue(ctx, ["metric", "events"], "event outside the window");
  const ordered = events.every(
    (e, i) => i === 0 || e.tMs > events[i - 1]!.tMs || (e.tMs === events[i - 1]!.tMs && e.track > events[i - 1]!.track),
  );
  if (!ordered) issue(ctx, ["metric", "events"], "events must be ordered by (tMs, track)");
}

export type Reading = z.infer<typeof ReadingV1>;

export class ReadingMismatch extends Error {
  override name = "ReadingMismatch";
  constructor(readonly issues: string[]) {
    super(`reading does not follow its spec: ${issues.join("; ")}`);
  }
}

/**
 * Check a (schema-valid) reading against the spec it claims to follow. Throws ReadingMismatch listing every issue.
 * The tracking range is [start − preroll, end + postroll): every segment must overlap it, and an ok reading's
 * (contiguous) segments must cover it.
 */
export function checkReading(reading: Reading, { spec, hash }: EncodedSpec): void {
  const issues: string[] = [];
  const r = ReadingV1.parse(reading);
  if (r.specHash !== hash) issues.push(`specHash ${r.specHash} is not the spec's ${hash}`);
  if (r.engine.modelSha256 !== spec.detector.sha256) issues.push("engine ran a different model");
  if (r.engine.ort !== spec.detector.ort) issues.push(`engine ORT ${r.engine.ort}, spec pins ${spec.detector.ort}`);
  if (r.engine.ffmpeg.split(".").slice(0, 2).join(".") !== spec.decode.ffmpeg)
    issues.push(`engine ffmpeg ${r.engine.ffmpeg}, spec pins ${spec.decode.ffmpeg}`);
  if (r.window.lengthMs !== spec.window.lengthS * 1000) issues.push("window length differs from the spec");

  const range = trackingRange(spec, r.window.startMs);
  if (!r.segments.every((s) => overlaps(s, range))) issues.push("a segment lies outside the tracking range");

  if (r.status === "ok" || r.status === "view_mismatch") {
    if (r.view.kind !== spec.view.kind) issues.push(`view kind ${r.view.kind}, spec has ${spec.view.kind}`);
    else if (r.view.kind === "sobel_orientation_v1" && spec.view.kind === "sobel_orientation_v1")
      if (r.view.threshold !== spec.view.threshold) issues.push("view threshold differs from the spec");
  }
  if (isFootageDerived(r.status) && !covers(r.segments, range)) issues.push("segments do not cover the tracking range");
  if (r.status === "ok") {
    if (r.metric.kind !== spec.metric.kind) issues.push(`metric ${r.metric.kind}, spec has ${spec.metric.kind}`);
    const classes = new Set(spec.detector.classes);
    if (r.metric.events.some((e) => !classes.has(e.cls))) issues.push("an event's class is not in the spec");
  }
  if (issues.length) throw new ReadingMismatch(issues);
}

/** The (value, evidence root, status) a verifier commits to for this reading. Throws unless the status is
 * footage-derived (isFootageDerived): failure readings are published, never committed. */
export const revealOf = (r: Reading): Reveal =>
  Reveal.of(r.status === "ok" ? BigInt(r.value) : 0n, fromHex(r.evidenceRoot), r.status);

/**
 * What a verifier's operator key signs: sha256(tag || verifier[32] || JCS(reading)), where verifier is the Verifier
 * account address, so a signature can't be re-attributed to another verifier.
 */
export function readingDigest(reading: Reading, verifier: string): Uint8Array {
  return sha256(READING_TAG, base58.decode(pubkey.parse(verifier)), canonicalBytes(ReadingV1.parse(reading)));
}

/** A Reading as published by a verifier. The API also checks that `operator` is the Verifier account's operator. */
export const SignedReadingV1 = z.strictObject({
  reading: ReadingV1,
  /** Verifier account address (the stake identity). */
  verifier: pubkey,
  /** The verifier's operator key, which signs. */
  operator: pubkey,
  /** ed25519 by `operator` over readingDigest(reading, verifier). */
  signature,
});
export type SignedReading = z.infer<typeof SignedReadingV1>;

export function signReading(reading: Reading, verifier: string, operatorSecretKey: Uint8Array): SignedReading {
  const digest = readingDigest(reading, verifier);
  const operator = base58.encode(ed25519.getPublicKey(operatorSecretKey));
  const sig = base58.encode(ed25519.sign(digest, operatorSecretKey));
  return SignedReadingV1.parse({ reading, verifier, operator, signature: sig });
}

/** Schema-valid and correctly signed by its operator key. */
export function verifySignedReading(input: unknown): SignedReading {
  const env = SignedReadingV1.parse(input);
  const ok = ed25519.verify(
    base58.decode(env.signature),
    readingDigest(env.reading, env.verifier),
    base58.decode(env.operator),
  );
  if (!ok) throw new Error("signature does not verify");
  return env;
}
