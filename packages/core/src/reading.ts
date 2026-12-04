// Reading v1: what `parallax read` emits for one window, and what a verifier signs and publishes.
//
// Integer-only, so it canonicalizes (jcs.ts). The status is the discriminant: only an ok reading has a value and a
// metric result, so a failed reading cannot carry a count. revealOf() is the single place a Reading becomes the
// (value, evidence root, status) a verifier commits to. Locked by vectors/reading.json.

import { z } from "zod";
import { ascii, fromHex, sha256, toHex } from "./bytes";
import { reveal, type Reveal } from "./commitment";
import { evidenceRoot } from "./evidence";
import { canonicalBytes } from "./jcs";
import { ascending, milli, nat, pos, pubkey, sha256Hex, signature } from "./schema";

export const READING_TAG = ascii("parallax/reading/v1\n");

const segment = z.strictObject({
  sq: nat,
  /** Segment start from #EXT-X-PROGRAM-DATE-TIME, ms since the Unix epoch. Not part of the evidence root. */
  pdtMs: nat,
  /** sha256 of the segment's video payload (mpegts.ts). */
  payloadHash: sha256Hex,
});

const engine = z.strictObject({
  version: z.string().min(1),
  ort: z.string().min(1),
  ffmpeg: z.string().min(1),
  modelSha256: sha256Hex,
});

const viewNone = z.strictObject({ kind: z.literal("none") });
const viewSobel = z.strictObject({ kind: z.literal("sobel_orientation_v1"), score: milli, threshold: milli });
const viewResult = z.discriminatedUnion("kind", [viewNone, viewSobel]);

const lineCrossingResult = z.strictObject({
  kind: z.literal("line_crossing"),
  /** Every counted crossing, ordered by (tMs, track). tMs is the interpolated crossing time from window start. */
  events: z.array(z.strictObject({ tMs: nat, track: nat, dir: z.union([z.literal(1), z.literal(-1)]), cls: nat })),
});

const base = {
  schema: z.literal(1),
  specHash: sha256Hex,
  window: z.strictObject({ startMs: nat, lengthMs: pos }),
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
const feedDown = z.strictObject({ ...base, status: z.literal("feed_down") });

export const ReadingV1 = z
  .discriminatedUnion("status", [ok, viewMismatch, missingSegments, feedDown])
  .superRefine((r, ctx) => {
    const sqs = r.segments.map((s) => s.sq);
    if (!ascending(sqs)) ctx.addIssue({ code: "custom", path: ["segments"], message: "sq must be strictly ascending" });
    else {
      const root = toHex(evidenceRoot(r.segments.map((s) => ({ sq: s.sq, payloadHash: fromHex(s.payloadHash) }))));
      if (root !== r.evidenceRoot)
        ctx.addIssue({ code: "custom", path: ["evidenceRoot"], message: "does not match segments" });
    }
    if (r.status !== "ok") return;
    switch (r.metric.kind) {
      case "line_crossing":
        checkLineCrossing(r.value, r.window.lengthMs, r.metric.events, ctx);
    }
  });

function checkLineCrossing(
  value: number,
  lengthMs: number,
  events: { tMs: number; track: number }[],
  ctx: z.RefinementCtx,
) {
  if (value !== events.length)
    ctx.addIssue({ code: "custom", path: ["value"], message: "line_crossing value must equal the number of events" });
  if (events.some((e) => e.tMs >= lengthMs))
    ctx.addIssue({ code: "custom", path: ["metric", "events"], message: "event outside the window" });
  if (
    events.some(
      (e, i) =>
        i > 0 && (e.tMs < events[i - 1]!.tMs || (e.tMs === events[i - 1]!.tMs && e.track <= events[i - 1]!.track)),
    )
  )
    ctx.addIssue({ code: "custom", path: ["metric", "events"], message: "events must be ordered by (tMs, track)" });
}

export type Reading = z.infer<typeof ReadingV1>;

/** What a verifier signs: sha256(tag || JCS(reading)). */
export const readingDigest = (r: Reading): Uint8Array => sha256(READING_TAG, canonicalBytes(ReadingV1.parse(r)));

/** The (value, evidence root, status) a verifier commits to for this reading. */
export const revealOf = (r: Reading): Reveal =>
  reveal(r.status === "ok" ? BigInt(r.value) : 0n, fromHex(r.evidenceRoot), r.status);

/** A Reading as published by a verifier: ed25519 signature by the operator key over readingDigest(reading). */
export const SignedReadingV1 = z.strictObject({
  reading: ReadingV1,
  /** Verifier account address (the stake identity). */
  verifier: pubkey,
  /** The verifier's operator key, which signs. */
  operator: pubkey,
  signature,
});
export type SignedReading = z.infer<typeof SignedReadingV1>;
