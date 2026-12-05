// The view check: does the window show the scene the spec's geometry was drawn on? A spec's view is two checks, run
// on the same five pictures of the window (one decode), always both: identity, sobel_orientation_v1
// (sobel-orientation.ts: a gradient-orientation fingerprint over a mask of static scenery, architecture §3.3: which
// camera), and aim, edge_alignment_v1 (edge-alignment.ts: pointed the same way, at the same zoom and roll). The view
// matches iff both do (core's viewMatches). The blobs both need are loaded and checked when the engine is created.

import { type IdentityViewResult, type Spec, type ViewResult } from "@parallax/core";
import { join } from "node:path";
import type { Deadline } from "./deadline";
import {
  aim,
  aimViewResult,
  checkAim,
  decodeAimReference,
  type AimReference,
  type AimTolerance,
} from "./edge-alignment";
import { EngineRefusal } from "./errors";
import type { Decoder, FramePlan, ViewCheck } from "./pipeline";
import { framesIn, type FetchedSegment } from "./segment";
import {
  boxSide,
  checkView,
  decodeMask,
  decodeReference,
  features,
  sampledSegments,
  ViewBlobError,
  windowScore,
  type CellHistograms,
  type Mask,
} from "./sobel-orientation";

type Rung = Spec["source"]["rung"];
type IdentityView = Spec["view"]["identity"];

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

/** The identity check of a spec's view: its blobs loaded and checked, and the window's result from its pictures. */
export class SobelOrientationV1 {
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
  static async load(view: IdentityView, rung: Rung, blobsDir: string): Promise<SobelOrientationV1> {
    if (boxSide(rung.width, rung.height) === null)
      throw new EngineRefusal(`view kind ${view.kind} has no grid for a ${rung.width}x${rung.height} rung`);
    const mask = decodeMask(await loadBlob(blobsDir, view.mask));
    const reference = decodeReference(await loadBlob(blobsDir, view.reference));
    checkView(mask, reference, view.threshold);
    return new SobelOrientationV1(mask, reference, view.threshold, rung);
  }

  /** The window's score from its pictures (viewPictures), with the spec's threshold. */
  result(pictures: readonly Uint8Array[]): IdentityViewResult {
    const { width: w, height: h } = this.rung;
    return {
      kind: "sobel_orientation_v1",
      score: windowScore(
        pictures.map((p) => features(p, w, h)),
        this.reference,
        this.mask,
      ).score,
      threshold: this.threshold,
    };
  }
}

export class IdentityAndAim implements ViewCheck {
  private constructor(
    private readonly identity: SobelOrientationV1,
    private readonly reference: AimReference,
    private readonly tolerance: AimTolerance,
    private readonly rung: Rung,
  ) {}

  /**
   * Both checks, their blobs read from `blobsDir`. Refuses as SobelOrientationV1.load does for the identity, and
   * (EngineRefusal) aim tolerances or (ViewBlobError) an aim reference blob that edge_alignment_v1 may not pin
   * (decodeAimReference, checkAim).
   */
  static async load(view: Spec["view"], rung: Rung, blobsDir: string): Promise<IdentityAndAim> {
    const identity = await SobelOrientationV1.load(view.identity, rung, blobsDir);
    const reference = decodeAimReference(await loadBlob(blobsDir, view.aim.reference));
    const tolerance = { maxShift: view.aim.maxShift, maxScale: view.aim.maxScale, maxRoll: view.aim.maxRoll };
    checkAim(reference, tolerance);
    return new IdentityAndAim(identity, reference, tolerance, rung);
  }

  /** Decodes the five pictures once (viewPictures: only the sampled segments, each on its own) and runs both checks. */
  async check(segments: readonly FetchedSegment[], decoder: Decoder, deadline: Deadline): Promise<ViewResult> {
    return this.score(await viewPictures(segments, this.rung, decoder, deadline));
  }

  /** Both checks on a window's five pictures (viewPictures). */
  score(pictures: readonly Uint8Array[]): ViewResult {
    return {
      identity: this.identity.result(pictures),
      aim: aimViewResult(aim(pictures, this.rung.width, this.rung.height, this.reference), this.tolerance),
    };
  }
}

/**
 * The luma pictures sobel_orientation_v1 scores in a window of `segments` (the tracking range's, ascending sq): the
 * first frame of each sampled segment, in sampled order, VIEW_FRAMES of them. A segment sampled more than once (a
 * window of fewer than five segments) is decoded once and appears at each of its positions.
 */
export async function viewPictures(
  segments: readonly FetchedSegment[],
  rung: Rung,
  decoder: Decoder,
  deadline: Deadline,
): Promise<Uint8Array[]> {
  const picks = sampledSegments(segments.length);
  const pictures = new Map<number, Uint8Array>();
  for (const i of new Set(picks)) {
    const segment = segments[i]!;
    pictures.set(i, await firstPicture(segment, framesIn(segment.durMs, rung.fps), rung, decoder, deadline));
  }
  return picks.map((i) => pictures.get(i)!);
}

/**
 * The luma plane of a segment's first frame (its IDR picture, segment.ts), the segment decoded on its own at the
 * rung's full size. `frames`: the frames the segment holds.
 */
export async function firstPicture(
  segment: FetchedSegment,
  frames: number,
  rung: Rung,
  decoder: Decoder,
  deadline: Deadline,
): Promise<Uint8Array> {
  const { width: w, height: h } = rung;
  const plan: FramePlan = {
    firstSampled: 0,
    // Exactly the segment's first frame.
    sampleEvery: frames,
    crop: { x: 0, y: 0, w, h },
    scale: { w, h },
    pad: { w, h, gray: 0 },
    pixelFormat: "luma",
  };
  const decoded = [];
  for await (const f of decoder.frames([segment], plan, deadline)) decoded.push(f);
  if (decoded.length !== 1 || decoded[0]!.index !== 0)
    throw new Error(`decoded frames [${decoded.map((f) => f.index).join(",")}] of sq ${segment.sq}, not [0]`);
  return decoded[0]!.pixels;
}
