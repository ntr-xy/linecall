// OrtYolox: YOLOX (COCO, legacy BGR 0–255 input, letterbox gray 114) on ONNX Runtime's CPU execution provider.
//
// The network's floats end here. Each candidate's box is mapped back to the frame and quantized to frame units;
// class-agnostic NMS and containment suppression (nested cab/trailer boxes are one vehicle) then run on those
// integers, so everything downstream is exact. ORT's version, the thread count and the model's sha256 are pinned by
// the spec: a different thread count changes the floats (S2), so the engine refuses any mismatch.
//
// The input may be rectangular ([w, h], e.g. 640x320 for a wide ROI): the ROI is scaled to fit and padded to w×h,
// the tensor is [1, 3, h, w] and the decode grid has w/s × h/s cells per stride. The model's input is static, so the
// spec's `input` must equal the shape the ONNX file declares. Boxes map back to the frame with each axis's own scale
// (the scaled ROI's width and height are rounded separately, so the two differ slightly).

import { toHex, type Spec } from "@parallax/core";
import * as ort from "onnxruntime-node";
import { EngineRefusal } from "./errors";
import { checkOrt } from "./ort";
import { FRAME_UNITS, containedAbove, iouAbove, type Box, type Viewport } from "./geometry";
import type { Detection, Detector, FrameGeometry } from "./pipeline";

type YoloxSpec = Extract<Spec["detector"], { kind: "yolox" }>;

const LETTERBOX_GRAY = 114;
const STRIDES = [8, 16, 32] as const;

export class OrtYolox implements Detector {
  readonly geometry: FrameGeometry;
  private readonly grid: Int32Array;
  private readonly conf: number;

  private constructor(
    private readonly session: ort.InferenceSession,
    private readonly spec: YoloxSpec,
    private readonly vp: Viewport,
  ) {
    const { crop, scaled, input } = vp;
    this.geometry = {
      crop,
      scale: scaled,
      pad: { w: input.w, h: input.h, gray: LETTERBOX_GRAY },
      pixelFormat: "bgr24",
    };
    this.grid = grid(input.w, input.h);
    this.conf = spec.conf / 1000;
  }

  /** Refuses (EngineRefusal) unless ORT and the model file are exactly the spec's. */
  static async create(spec: Spec, vp: Viewport, modelFile: string): Promise<OrtYolox> {
    const det = spec.detector;
    await checkOrt(det.ort);
    const bytes = await Bun.file(modelFile).bytes();
    const sha = toHex(new Bun.CryptoHasher("sha256").update(bytes).digest());
    if (sha !== det.sha256)
      throw new EngineRefusal(`model ${modelFile} has sha256 ${sha}, the spec pins ${det.sha256}`);
    const session = await ort.InferenceSession.create(bytes, {
      executionProviders: [det.provider],
      intraOpNumThreads: det.threads,
      interOpNumThreads: 1,
      graphOptimizationLevel: "all",
    });
    const meta = session.inputMetadata[0];
    const shape = meta && "shape" in meta ? meta.shape : null;
    const [w, h] = det.input;
    if (JSON.stringify(shape) !== JSON.stringify([1, 3, h, w]))
      throw new EngineRefusal(
        `model ${det.sha256} takes input ${JSON.stringify(shape)}, the spec says [1, 3, ${h}, ${w}]`,
      );
    return new OrtYolox(session, det, vp);
  }

  async detect(bgr: Uint8Array): Promise<Detection[]> {
    return suppress(await this.candidates(bgr), this.spec.nms, this.spec.contain);
  }

  /**
   * The candidates before NMS: every anchor above the confidence threshold, in anchor order, with its float score
   * (used only for NMS order) and its box in frame units. Exposed so detection dumps can replay NMS variants.
   */
  async candidates(bgr: Uint8Array): Promise<Candidate[]> {
    const { w, h } = this.vp.input;
    const plane = w * h;
    if (bgr.length !== 3 * plane) throw new Error(`frame is ${bgr.length} bytes, expected ${3 * plane}`);
    const chw = new Float32Array(3 * plane);
    for (let i = 0; i < plane; i++) {
      chw[i] = bgr[i * 3]!;
      chw[plane + i] = bgr[i * 3 + 1]!;
      chw[2 * plane + i] = bgr[i * 3 + 2]!;
    }
    const out = await this.session.run({ [this.session.inputNames[0]!]: new ort.Tensor("float32", chw, [1, 3, h, w]) });
    const t = out[this.session.outputNames[0]!]!;
    const anchors = this.grid.length / 3;
    const [, n, width] = t.dims;
    if (n !== anchors || width === undefined || width < 6)
      throw new Error(`YOLOX output dims [${t.dims}] do not fit a ${w}x${h} input (${anchors} anchors)`);
    return this.decode(t.data as Float32Array, width);
  }

  private decode(o: Float32Array, width: number): Candidate[] {
    const { classes } = this.spec;
    const numClasses = width - 5;
    if (classes.at(-1)! >= numClasses)
      throw new Error(`spec class ${classes.at(-1)} not in a ${numClasses}-class model`);
    const { crop, frame, scaled } = this.vp;
    // Input pixel -> frame pixel, per axis: the ROI's crop.w×crop.h pixels were scaled to exactly scaled.w×scaled.h.
    const toUnitsX = (x: number) => Math.round((((x * crop.w) / scaled.w + crop.x) / frame.w) * FRAME_UNITS);
    const toUnitsY = (y: number) => Math.round((((y * crop.h) / scaled.h + crop.y) / frame.h) * FRAME_UNITS);

    const cands: Candidate[] = [];
    for (let i = 0; i < this.grid.length / 3; i++) {
      const b = i * width;
      const obj = o[b + 4]!;
      if (obj < this.conf) continue;
      let cls = -1;
      let p = 0;
      for (const c of classes)
        if (o[b + 5 + c]! > p) {
          p = o[b + 5 + c]!;
          cls = c;
        }
      const score = obj * p;
      if (score < this.conf) continue;
      const gx = this.grid[i * 3]!;
      const gy = this.grid[i * 3 + 1]!;
      const s = this.grid[i * 3 + 2]!;
      const cx = (o[b]! + gx) * s;
      const cy = (o[b + 1]! + gy) * s;
      const bw = Math.exp(o[b + 2]!) * s;
      const bh = Math.exp(o[b + 3]!) * s;
      const box: Box = [toUnitsX(cx - bw / 2), toUnitsY(cy - bh / 2), toUnitsX(cx + bw / 2), toUnitsY(cy + bh / 2)];
      cands.push({ score, det: { box, cls } });
    }
    return cands;
  }
}

/** A detection before NMS, with the network's score. */
export type Candidate = { score: number; det: Detection };

/**
 * Class-agnostic NMS with containment suppression, on integer boxes: candidates in descending score (equal scores
 * keep their order: anchor order), each kept unless its IoU with a kept box is above `nms` or more than `contain` of
 * the smaller box lies inside a kept one (all in 1e-3).
 */
export function suppress(cands: readonly Candidate[], nms: number, contain: number): Detection[] {
  const keep: Detection[] = [];
  for (const { det } of [...cands].sort((a, b) => b.score - a.score))
    if (keep.every((k) => !iouAbove(k.box, det.box, nms) && !containedAbove(k.box, det.box, contain))) keep.push(det);
  return keep;
}

/** Per anchor: grid x, grid y, stride; strides 8, 16, 32, rows then columns. */
function grid(w: number, h: number): Int32Array {
  const g: number[] = [];
  for (const s of STRIDES) for (let y = 0; y < h / s; y++) for (let x = 0; x < w / s; x++) g.push(x, y, s);
  return Int32Array.from(g);
}
