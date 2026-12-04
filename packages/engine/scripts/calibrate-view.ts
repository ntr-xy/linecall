// Calibrate sobel_orientation_v1 for one camera under the protocol declared before any calibration score
// (TRACKER-DECISIONS.md, "view calibration protocol"): leave-one-window-out scores of the positives, the declared
// negatives against the final reference and mask, the threshold rule's verdict, and the mask.
//
//   bun packages/engine/scripts/calibrate-view.ts --manifest <file.json> --out <prefix> [--write-blobs <dir>]
//
// The manifest (paths absolute, or relative to the manifest's directory):
//   { "camera": "Tokyo", "video": "ErHJBXTmm2Q", "zone": "JST", "utcOffsetMinutes": 540,
//     "status": "provisional" | "final", "spec": "<spec file: its decode recipe and rung>",
//     "positives": ["<capture dir>", ...],
//     "negatives": [{ "path": "<capture dir or loose .ts>", "required": true | false, "note": "..." }, ...] }
// A capture directory is spikes/s1-segments' `<session>@<itag>[+<tag>]` (report.json + <sq>.ts); its segments are read
// by sq from report.json, the directory is never listed, and any path mentioning `heldout` is refused before it is
// touched. The transforms of the positives and the synthetic pictures are fixed by the protocol (src/view-calibration.ts),
// not by the manifest. Writes <prefix>.json and <prefix>.md; with --write-blobs, and only on a pass, the mask and
// reference blobs (storeBlob) and prints their sha256. Deterministic: the same inputs give the same bytes.

import { contiguous, decodeSpec, overlaps, segmentEvidence, videoPayload } from "@parallax/core";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import {
  Deadline,
  FfmpegDecoder,
  firstPicture,
  firstSliceType,
  READ_BUDGET_MS,
  selectWindow,
  sobelOrientationV1 as v1,
  storeBlob,
  streamFormat,
  validateSegment,
  viewPictures,
  type FetchedSegment,
} from "../src/index";
import {
  calibrate,
  leaveOneOut,
  maskCells,
  maskPicture,
  refuseHeldOut,
  REPORTED_TRANSFORMS,
  REQUIRED_TRANSFORMS,
  SYNTHETICS,
  thresholdRule,
  windowScore,
  type Transform,
} from "../src/view-calibration";

const ROOT = join(import.meta.dir, "../../..");
const SELF_TEST = join(ROOT, "vectors/mpegts/boston-4849211-itag95-whole.mpegts");

const { values } = parseArgs({
  options: {
    manifest: { type: "string" },
    out: { type: "string" },
    "write-blobs": { type: "string" },
  },
});
if (!values.manifest || !values.out) {
  console.error("usage: calibrate-view.ts --manifest <file.json> --out <prefix> [--write-blobs <dir>]");
  process.exit(64);
}

const Manifest = z.strictObject({
  camera: z.string().min(1),
  video: z.string().min(1),
  zone: z.string().min(1),
  utcOffsetMinutes: z.int(),
  status: z.enum(["provisional", "final"]),
  spec: z.string().min(1),
  positives: z.array(z.string().min(1)).min(2),
  negatives: z.array(z.strictObject({ path: z.string().min(1), required: z.boolean(), note: z.string() })).min(1),
});
const manifestDir = dirname(resolve(values.manifest));
for (const ext of [".json", ".md"])
  if (resolve(values.out + ext) === resolve(values.manifest)) {
    console.error(`--out ${values.out} would overwrite the manifest`);
    process.exit(64);
  }
const at = (p: string) => (isAbsolute(p) ? p : join(manifestDir, p));
const manifest = Manifest.parse(await Bun.file(values.manifest).json());
const positives = manifest.positives.map(at);
const negatives = manifest.negatives.map((n) => ({ ...n, path: at(n.path) }));
// Before any input is touched.
for (const p of [...positives, ...negatives.map((n) => n.path)]) refuseHeldOut(p);

const { spec } = decodeSpec(await Bun.file(at(manifest.spec)).bytes());
const rung = spec.source.rung;
const { width: W, height: H } = rung;
const decoder = await FfmpegDecoder.create(spec.decode);
await decoder.selfTest(await Bun.file(SELF_TEST).bytes());

// ---------------------------------------------------------------------------------------------------------------
// Windows: the pictures the view check scores

type Window = {
  label: string;
  path: string;
  video: string;
  /** The span read: the capture's own window, or null for a loose segment file. */
  span: { startMs: number; endMs: number } | null;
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
 * A capture directory read as the engine reads a window: selectWindow over the capture's span, every segment
 * validated. A capture that does not hold its whole span is refused if `whole` (a positive), else read as its segments
 * overlapping the span, which must be one unbroken run (protocol amendment).
 */
async function captureWindow(dir: string, whole: boolean): Promise<Window> {
  refuseHeldOut(dir);
  const report = Report.parse(await Bun.file(join(dir, "report.json")).json());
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
    const bytes = await Bun.file(join(dir, `${s.sq}.ts`)).bytes();
    segments.push({ ...s, bytes, payloadHash: validateSegment(bytes, s, rung) });
  }
  const sampled = v1.sampledSegments(segments.length).map((i) => segments[i]!.sq);
  const pictures = await viewPictures(segments, rung, decoder, Deadline.after(READ_BUDGET_MS));
  const label = `${report.video} ${report.window.start} ${basename(dir)}`;
  const partial = sel.ok ? null : `partial: ${sel.reason}`;
  return { label, path: dir, video: report.video, span, sqs: segments.map((s) => s.sq), sampled, partial, pictures };
}

/** A loose segment file: a window of one segment, its first frame at every sampled position. */
async function looseWindow(file: string): Promise<Window> {
  refuseHeldOut(file);
  const bytes = await Bun.file(file).bytes();
  const es = videoPayload(bytes).payload;
  const format = streamFormat(es);
  if (format.codec !== rung.codec || format.width !== W || format.height !== H)
    throw new Error(`${file} is ${format.width}x${format.height} ${format.codec}, the rung is ${W}x${H} ${rung.codec}`);
  if (firstSliceType(es) !== 5) throw new Error(`${file} does not start with an IDR slice`);
  const { payloadHash, accessUnits } = segmentEvidence(bytes);
  // No index lists it, so it has no place in time; only its bytes are decoded.
  const segment: FetchedSegment = { sq: 0, pdtMs: 0, durMs: 1, bytes, payloadHash };
  const picture = await firstPicture(segment, accessUnits, rung, decoder, Deadline.after(READ_BUDGET_MS));
  const picks = v1.sampledSegments(1);
  const video = basename(file).replace(/\.ts$/, "");
  return {
    label: `${video} (loose ${basename(file)})`,
    path: file,
    video,
    span: null,
    sqs: [0],
    sampled: picks,
    partial: null,
    pictures: picks.map(() => picture),
  };
}

const readWindow = (path: string, whole: boolean) =>
  path.endsWith(".ts") ? looseWindow(path) : captureWindow(path, whole);
const featuresOf = (pictures: readonly Uint8Array[]) => pictures.map((p) => v1.features(p, W, H));

const iso = (ms: number) => new Date(ms).toISOString();
const local = (ms: number) => {
  const t = new Date(ms + manifest.utcOffsetMinutes * 60_000).toISOString();
  return `${t.slice(0, 10)} ${t.slice(11, 16)} ${manifest.zone}`;
};

// ---------------------------------------------------------------------------------------------------------------
// Positives

const pos: Window[] = [];
for (const dir of positives) {
  const w = await readWindow(dir, true);
  if (w.video !== manifest.video) throw new Error(`positive ${dir} is a capture of ${w.video}, not ${manifest.video}`);
  if (!w.span) throw new Error(`positive ${dir} is not a capture window`);
  const same = pos.find((p) => p.span!.startMs < w.span!.endMs && w.span!.startMs < p.span!.endMs);
  if (same) throw new Error(`positives ${same.path} and ${dir} overlap: one window counts once`);
  pos.push(w);
  console.error(`positive ${w.label}: sampled sq ${w.sampled.join(", ")}`);
}
const posFeatures = pos.map((w) => featuresOf(w.pictures));
const loo = leaveOneOut(posFeatures);
const final = calibrate(posFeatures);
const finalCells = maskCells(final.mask);

// ---------------------------------------------------------------------------------------------------------------
// Negatives, all against the final reference and mask

type Scored = { name: string; required: boolean; kind: string; note: string; score: number; frames: number[] };
const scored: Scored[] = [];
const score = (frames: ReturnType<typeof featuresOf>) => windowScore(frames, final.reference, final.mask);

for (const n of negatives) {
  const w = await readWindow(n.path, false);
  if (n.required && w.video === manifest.video)
    throw new Error(`required negative ${n.path} is a capture of the camera itself (${w.video})`);
  const where = [w.span ? `sampled sq ${w.sampled.join(", ")}` : "", w.partial ?? ""].filter(Boolean).join("; ");
  scored.push({
    name: w.label,
    required: n.required,
    kind: "camera",
    note: [n.note, where].filter(Boolean).join("; "),
    ...score(featuresOf(w.pictures)),
  });
  console.error(`negative ${w.label}: ${scored.at(-1)!.score}`);
}
const transformed = (t: Transform, required: boolean) =>
  pos.map((w) => ({
    name: `${t.name}: ${w.label}`,
    required,
    kind: "transform",
    note: "",
    ...score(featuresOf(w.pictures.map((luma) => t.apply({ luma, width: W, height: H })))),
  }));
for (const t of REQUIRED_TRANSFORMS) scored.push(...transformed(t, true));
for (const t of REPORTED_TRANSFORMS) scored.push(...transformed(t, false));
for (const s of SYNTHETICS)
  scored.push({ name: s.name, required: true, kind: "synthetic", note: "", ...score(featuresOf(s.frames(W, H))) });

const required = scored.filter((s) => s.required);
const verdict = thresholdRule(
  loo.map((l) => l.score),
  required.map((s) => s.score),
  finalCells,
);
const worst = required.filter((s) => s.score === verdict.n).map((s) => s.name);

// ---------------------------------------------------------------------------------------------------------------
// Report

const report = {
  camera: manifest.camera,
  video: manifest.video,
  status: manifest.status,
  spec: { rung, ffmpeg: decoder.version },
  positives: pos.map((w, i) => ({
    window: w.label,
    path: w.path,
    span: { start: iso(w.span!.startMs), end: iso(w.span!.endMs), local: local(w.span!.startMs) },
    segments: w.sqs.length,
    sampled: w.sampled,
    looScore: loo[i]!.score,
    looFrames: loo[i]!.frames,
    looMaskCells: loo[i]!.maskCells,
    inSampleScore: score(posFeatures[i]!).score,
  })),
  final: {
    maskCells: finalCells,
    edgedCells: final.edged,
    stabilityCutoff: final.cutoff,
    mask: maskPicture(final.mask),
  },
  negatives: scored,
  verdict: { ...verdict, nFrom: worst },
};

const md: string[] = [];
const line = (s = "") => md.push(s);
line(`## ${manifest.camera} \`${manifest.video}\` — ${manifest.status.toUpperCase()}`);
line();
line(`Rung ${W}x${H} ${rung.codec} ${rung.fps} fps; ffmpeg ${decoder.version} (self-test passed).`);
line();
line("### Positives (leave-one-window-out)");
line();
line("| window | span start, local | segments | sampled sq | LOO score | LOO frames | LOO mask cells | in-sample |");
line("|---|---|---|---|---|---|---|---|");
for (const p of report.positives)
  line(
    `| ${p.window} | ${p.span.local} | ${p.segments} | ${p.sampled.join(", ")} | **${p.looScore}** | ` +
      `${p.looFrames.join(", ")} | ${p.looMaskCells} | ${p.inSampleScore} |`,
  );
if (pos.length === 2) {
  line();
  line("Only two positive windows: each leave-one-out score rests on a reference of one other window (weak).");
}
line();
line(
  `### Final mask: ${finalCells} cells (of ${final.edged} with edges in the reference; stability cutoff ${final.cutoff})`,
);
line();
line("```");
line(report.final.mask);
line("```");
line();
for (const [title, rows] of [
  ["Required negatives", scored.filter((s) => s.required)],
  ["Reported only (not required to fail)", scored.filter((s) => !s.required)],
] as const) {
  line(`### ${title}`);
  line();
  line("| negative | kind | score | frames | note |");
  line("|---|---|---|---|---|");
  for (const s of rows) line(`| ${s.name} | ${s.kind} | **${s.score}** | ${s.frames.join(", ")} | ${s.note} |`);
  line();
}
line("### Each negative's highest window score");
line();
line("| negative | required | windows | highest | lowest |");
line("|---|---|---|---|---|");
const byName = new Map<string, Scored[]>();
for (const s of scored) {
  const key = s.kind === "transform" ? s.name.slice(0, s.name.indexOf(":")) : s.name;
  byName.set(key, [...(byName.get(key) ?? []), s]);
}
for (const [name, rows] of byName) {
  const scores = rows.map((r) => r.score);
  line(
    `| ${name} | ${rows[0]!.required ? "yes" : "no"} | ${rows.length} | ${Math.max(...scores)} | ${Math.min(...scores)} |`,
  );
}
line();
line("### Verdict");
line();
line(`P = ${verdict.p} (least LOO score), N = ${verdict.n} (${worst.join("; ")}), margin P - N = ${verdict.margin}.`);
line();
line(
  verdict.verdict === "pass"
    ? `**PASS**: threshold floor((P + N) / 2) = ${verdict.threshold}.`
    : `**INSUFFICIENT** (${verdict.why}): sobel_orientation_v1 does not separate this camera under the declared rules.`,
);
line();

await Bun.write(`${values.out}.json`, JSON.stringify(report, null, 2) + "\n");
await Bun.write(`${values.out}.md`, md.join("\n"));
console.error(`wrote ${values.out}.json and ${values.out}.md: ${verdict.verdict}, P ${verdict.p}, N ${verdict.n}`);

if (values["write-blobs"]) {
  if (verdict.verdict !== "pass") {
    console.error(`no blobs: the verdict is ${verdict.verdict}`);
    process.exit(1);
  }
  v1.checkView(final.mask, final.reference, verdict.threshold);
  const mask = await storeBlob(values["write-blobs"], v1.encodeMask(final.mask));
  const reference = await storeBlob(values["write-blobs"], v1.encodeReference(final.reference));
  console.log(JSON.stringify({ kind: "sobel_orientation_v1", mask, reference, threshold: verdict.threshold }));
}
