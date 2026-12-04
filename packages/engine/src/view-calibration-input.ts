// The windows view calibration reads (TRACKER-DECISIONS.md, "view calibration protocol" rules 0 and 1, its amendment
// on partial negatives, and the amendments "identity and aim, after the split", F1, and "the protocol as committed
// data"): every input refused by name, again by its resolved path, and if it is a file with more than one hard link,
// before its bytes are read; a capture directory read as the engine reads a window; a loose
// segment file as a window of one segment. A capture's segments are read by sq from its own report.json: no directory
// is ever listed.

import { contiguous, overlaps, type Spec } from "@parallax/core";
import { realpath, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { z } from "zod";
import { Deadline, READ_BUDGET_MS } from "./deadline";
import type { Decoder } from "./pipeline";
import { validateSegment, validateStream, type FetchedSegment } from "./segment";
import { sampledSegments } from "./sobel-orientation";
import { HeldOutRefusal, refuseHeldOut } from "./view-calibration";
import { firstPicture, viewPictures } from "./view";
import { selectWindow } from "./window";

type Rung = Spec["source"]["rung"];

/**
 * The path, refused (HeldOutRefusal) if it names a held-out capture, then resolved (symlinks followed) and refused
 * again if the resolved path does, or if it is a file with more than one hard link: another of its names may be in a
 * held-out capture, and no path says which. (A directory cannot be hard-linked.) Returns the resolved path, the one to
 * read.
 */
export async function resolveInput(path: string): Promise<string> {
  refuseHeldOut(path);
  const real = await realpath(path);
  refuseHeldOut(real);
  const s = await stat(real);
  if (s.isFile() && s.nlink > 1)
    throw new HeldOutRefusal(`${path} has ${s.nlink} hard links: one may be a held-out capture's, so it is never read`);
  return real;
}

/** A file's bytes, through resolveInput's two refusals. */
export async function readInput(path: string): Promise<Uint8Array> {
  return Bun.file(await resolveInput(path)).bytes();
}

/** A window of pictures as the view check scores them. */
export type CalibrationWindow = {
  label: string;
  /** The path as given, and as resolved. */
  path: string;
  real: string;
  video: string;
  /** The capture's window span, or null for a loose segment file. */
  span: { startMs: number; endMs: number } | null;
  /** A loose segment file's sha256 (of its bytes), which the protocol pins; null for a capture directory. */
  sha256: string | null;
  /** The window's segments (sq), and the sampled positions' sq. */
  sqs: number[];
  sampled: number[];
  /** Why the window is not the whole span (a negative capture that does not hold it), or null. */
  partial: string | null;
  pictures: Uint8Array[];
};

const Report = z.object({
  video: z.string(),
  window: z.object({ start: z.iso.datetime(), end: z.iso.datetime() }),
  segments: z.array(z.object({ sq: z.int().min(0), pdt: z.iso.datetime(), durationS: z.number().positive() })),
});

const wholeMs = (s: number, what: string) => {
  const ms = s * 1000;
  if (!Number.isInteger(ms)) throw new Error(`${what}: a duration of ${s} s is not a whole number of ms`);
  return ms;
};

/**
 * A capture directory read as the engine reads a window: selectWindow over the capture's span, every segment validated
 * (validateSegment), the pictures of viewPictures. A capture that does not hold its whole span is refused if `whole`
 * (a positive), else read as its segments overlapping the span, which must be one unbroken run (marked partial).
 */
export async function captureWindow(
  dir: string,
  whole: boolean,
  rung: Rung,
  decoder: Decoder,
): Promise<CalibrationWindow> {
  const real = await resolveInput(dir);
  const report = Report.parse(JSON.parse(new TextDecoder().decode(await readInput(join(real, "report.json")))));
  const span = { startMs: Date.parse(report.window.start), endMs: Date.parse(report.window.end) };
  const index = report.segments.map((s) => ({
    sq: s.sq,
    pdtMs: Date.parse(s.pdt),
    durMs: wholeMs(s.durationS, `${dir} sq ${s.sq}`),
  }));
  const range = { beginMs: span.startMs, endMs: span.endMs };
  const sel = selectWindow(index, range);
  const infos = sel.ok ? sel.segments : index.filter((s) => overlaps(s, range));
  if (!sel.ok && (whole || !infos.length || !contiguous(infos))) throw new Error(`${dir}: ${sel.reason}`);
  const segments: FetchedSegment[] = [];
  for (const s of infos) {
    const bytes = await readInput(join(real, `${s.sq}.ts`));
    segments.push({ ...s, bytes, payloadHash: validateSegment(bytes, s, rung) });
  }
  const sampled = sampledSegments(segments.length).map((i) => segments[i]!.sq);
  const pictures = await viewPictures(segments, rung, decoder, Deadline.after(READ_BUDGET_MS));
  return {
    label: `${report.video} ${report.window.start} ${basename(dir)}`,
    path: dir,
    real,
    video: report.video,
    span,
    sha256: null,
    sqs: segments.map((s) => s.sq),
    sampled,
    partial: sel.ok ? null : `partial: ${sel.reason}`,
    pictures,
  };
}

/**
 * A loose segment file (`<video>.ts`): a window of one segment, its first frame at every sampled position. Its bytes
 * pass validateStream (the rung's encode, starting with an IDR slice); no index lists it, so it has no place in time
 * and its frame count is what it holds.
 */
export async function looseWindow(file: string, rung: Rung, decoder: Decoder): Promise<CalibrationWindow> {
  const real = await resolveInput(file);
  const bytes = await Bun.file(real).bytes();
  const { payloadHash, accessUnits } = validateStream(bytes, rung);
  const segment: FetchedSegment = { sq: 0, pdtMs: 0, durMs: 1, bytes, payloadHash };
  const picture = await firstPicture(segment, accessUnits, rung, decoder, Deadline.after(READ_BUDGET_MS));
  const picks = sampledSegments(1);
  const video = basename(file).replace(/\.ts$/, "");
  return {
    label: `${video} (loose ${basename(file)})`,
    path: file,
    real,
    video,
    span: null,
    sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex"),
    sqs: [0],
    sampled: picks,
    partial: null,
    pictures: picks.map(() => picture),
  };
}

/** A `.ts` path is a loose segment file; anything else a capture directory. */
export const readWindow = (path: string, whole: boolean, rung: Rung, decoder: Decoder) =>
  path.endsWith(".ts") ? looseWindow(path, rung, decoder) : captureWindow(path, whole, rung, decoder);
