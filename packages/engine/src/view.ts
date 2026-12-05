// View checks: does the window show the scene the spec's geometry was drawn on?
//
// `none` is a spec whose reference view is not yet calibrated: every window passes. `sobel_orientation_v1`
// (sobel-orientation.ts: a gradient-orientation fingerprint over a mask of static scenery, architecture §3.3) scores
// the window against the spec's reference; the blobs it needs are loaded and checked when the engine is created.
// IdentityAndAim runs sobel_orientation_v1 (the identity check: which camera) and edge_alignment_v1 (edge-alignment.ts:
// the aim check: pointed the same way) on the same five pictures; it is the view the schema cut (slice 4e) puts in the
// spec, and is not yet chosen by any spec.

import { viewMatches, type Spec } from "@parallax/core";
import { join } from "node:path";
import type { Deadline } from "./deadline";
import { aim, aimMatches, checkAim, decodeAimReference, type AimReference, type AimTolerance } from "./edge-alignment";
import { EngineRefusal } from "./errors";
import type { Decoder, FramePlan, ViewCheck, ViewOutcome } from "./pipeline";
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
    const view = this.result(await viewPictures(segments, this.rung, decoder, deadline));
    return viewMatches(view) ? { matches: true, view } : { matches: false, view };
  }

  /** The window's score from its pictures (viewPictures), with the spec's threshold. */
  result(pictures: readonly Uint8Array[]): IdentityResult {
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

/** The aim half of the view slice 4e puts in the spec: edge_alignment_v1's reference blob and its tolerances. */
export type AimView = { kind: "edge_alignment_v1"; reference: string } & AimTolerance;
export type IdentityAndAimView = { identity: SobelView; aim: AimView };

export type IdentityResult = { kind: "sobel_orientation_v1"; score: number; threshold: number };
/** The window's aim (grid pixels; scale and roll permille) or unmeasured, with the spec's tolerances. */
export type AimViewResult =
  | ({ kind: "edge_alignment_v1"; measured: true; tx: number; ty: number; scale: number; roll: number } & AimTolerance)
  | ({ kind: "edge_alignment_v1"; measured: false } & AimTolerance);
/** Both checks' results, each with its own kind's match; combining them is core's (slice 4e). */
export type IdentityAndAimOutcome = {
  identity: IdentityResult;
  identityMatches: boolean;
  aim: AimViewResult;
  aimMatches: boolean;
};

export class IdentityAndAim {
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
  static async load(view: IdentityAndAimView, rung: Rung, blobsDir: string): Promise<IdentityAndAim> {
    const identity = await SobelOrientationV1.load(view.identity, rung, blobsDir);
    const reference = decodeAimReference(await loadBlob(blobsDir, view.aim.reference));
    const tolerance = { maxShift: view.aim.maxShift, maxScale: view.aim.maxScale, maxRoll: view.aim.maxRoll };
    checkAim(reference, tolerance);
    return new IdentityAndAim(identity, reference, tolerance, rung);
  }

  /** Decodes the five pictures once and runs both checks on them, always both. */
  async check(
    segments: readonly FetchedSegment[],
    decoder: Decoder,
    deadline: Deadline,
  ): Promise<IdentityAndAimOutcome> {
    const pictures = await viewPictures(segments, this.rung, decoder, deadline);
    const identity = this.identity.result(pictures);
    const window = aim(pictures, this.rung.width, this.rung.height, this.reference);
    const result: AimViewResult = window.fit
      ? {
          kind: "edge_alignment_v1",
          measured: true,
          tx: window.fit.tx,
          ty: window.fit.ty,
          scale: window.fit.scalePermille,
          roll: window.fit.rollPermille,
          ...this.tolerance,
        }
      : { kind: "edge_alignment_v1", measured: false, ...this.tolerance };
    return {
      identity,
      identityMatches: viewMatches(identity),
      aim: result,
      aimMatches: aimMatches(window, this.tolerance),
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
