// View checks: does the window show the scene the spec's geometry was drawn on?
//
// `none` is a spec whose reference view is not yet calibrated: every window passes. `sobel_orientation_v1`
// (sobel-orientation.ts: a gradient-orientation fingerprint over a mask of static scenery, architecture §3.3) scores
// the window against the spec's reference; the blobs it needs are loaded and checked when the engine is created.

import { viewMatches, type Spec } from "@parallax/core";
import { join } from "node:path";
import type { Deadline } from "./deadline";
import { EngineRefusal } from "./errors";
import type { Decoder, FramePlan, ViewCheck, ViewOutcome } from "./pipeline";
import { framesIn, type FetchedSegment } from "./segment";
import {
  boxSide,
  checkView,
  decodeMask,
  decodeReference,
  features,
  frameScore,
  median,
  sampledSegments,
  ViewBlobError,
  type CellHistograms,
  type Mask,
} from "./sobel-orientation";

export class NoViewCheck implements ViewCheck {
  async check(): Promise<ViewOutcome> {
    return { matches: true, view: { kind: "none" } };
  }
}

type Rung = Spec["source"]["rung"];
type SobelView = Extract<Spec["view"], { kind: "sobel_orientation_v1" }>;

/** The path of the blob with sha256 `sha` in a blobs directory. */
export const blobPath = (dir: string, sha: string) => join(dir, `${sha}.bin`);

/** Store `bytes` as a blob in `dir`; returns its sha256 (the spec's pin). */
export async function storeBlob(dir: string, bytes: Uint8Array): Promise<string> {
  const sha = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
  await Bun.write(blobPath(dir, sha), bytes);
  return sha;
}

/** The bytes of blob `sha` in `dir`; ViewBlobError if it is absent or its bytes do not hash to `sha`. */
export async function loadBlob(dir: string, sha: string): Promise<Uint8Array> {
  const path = blobPath(dir, sha);
  const file = Bun.file(path);
  if (!(await file.exists())) throw new ViewBlobError(`view blob ${path} does not exist`);
  const bytes = await file.bytes();
  const got = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
  if (got !== sha) throw new ViewBlobError(`view blob ${path} has sha256 ${got}, the spec pins ${sha}`);
  return bytes;
}

export class SobelOrientationV1 implements ViewCheck {
  private constructor(
    private readonly mask: Mask,
    private readonly reference: CellHistograms,
    private readonly threshold: number,
    private readonly rung: Rung,
  ) {}

  /**
   * The spec's view check, its blobs read from `blobsDir`. Refuses (EngineRefusal) a rung the kind has no grid for or
   * a threshold it may not have, and (ViewBlobError) a blob that is missing, is not the pinned bytes, is malformed, or
   * a mask and reference that cannot score (checkView).
   */
  static async load(view: SobelView, rung: Rung, blobsDir: string): Promise<SobelOrientationV1> {
    if (boxSide(rung.width, rung.height) === null)
      throw new EngineRefusal(`view kind ${view.kind} has no grid for a ${rung.width}x${rung.height} rung`);
    const mask = decodeMask(await loadBlob(blobsDir, view.mask));
    const reference = decodeReference(await loadBlob(blobsDir, view.reference));
    checkView(mask, reference, view.threshold);
    return new SobelOrientationV1(mask, reference, view.threshold, rung);
  }

  /** Decodes only the sampled segments, each on its own (each starts with an IDR picture, segment.ts). */
  async check(segments: readonly FetchedSegment[], decoder: Decoder, deadline: Deadline): Promise<ViewOutcome> {
    const picks = sampledSegments(segments.length);
    const scores = new Map<number, number>();
    for (const i of new Set(picks)) scores.set(i, await this.score(segments[i]!, decoder, deadline));
    const view = {
      kind: "sobel_orientation_v1" as const,
      score: median(picks.map((i) => scores.get(i)!)),
      threshold: this.threshold,
    };
    return viewMatches(view) ? { matches: true, view } : { matches: false, view };
  }

  /** The score of a segment's first frame. */
  private async score(segment: FetchedSegment, decoder: Decoder, deadline: Deadline): Promise<number> {
    const { width: w, height: h, fps } = this.rung;
    const plan: FramePlan = {
      firstSampled: 0,
      // Exactly the segment's first frame.
      sampleEvery: framesIn(segment.durMs, fps),
      crop: { x: 0, y: 0, w, h },
      scale: { w, h },
      pad: { w, h, gray: 0 },
      pixelFormat: "luma",
    };
    const frames = [];
    for await (const f of decoder.frames([segment], plan, deadline)) frames.push(f);
    if (frames.length !== 1 || frames[0]!.index !== 0)
      throw new Error(`decoded frames [${frames.map((f) => f.index).join(",")}] of sq ${segment.sq}, not [0]`);
    return frameScore(features(frames[0]!.pixels, w, h), this.reference, this.mask);
  }
}
