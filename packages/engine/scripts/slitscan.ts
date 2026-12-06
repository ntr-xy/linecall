// Slit-scans and frames for a blind hand count (packages/engine/HANDCOUNT.md). Nothing of the engine's output is read
// or drawn: no detections, no events, no counts.
//
//   bun packages/engine/scripts/slitscan.ts --capture <capture dir> --template <name> --start <RFC 3339> \
//       --out <dir> [--frames <n,n,...>]
//
// The capture is a capture directory as fetched (report.json and <sq>.ts). The window's segments are those of its
// tracking range ([start − preroll, end + postroll), selected as the engine selects them), each validated as the engine
// validates it; every frame of every segment is decoded, in order, so a frame index here is the engine's frame index
// (frame 0 is the first frame of the first segment, whose PDT is the footage's first PDT).
//
// Without --frames: the pixels under the template's counting line, from every frame, stacked over time: one image row
// per frame (repeated YSCALE times), so a vehicle crossing the line leaves one blob. Columns are 10 s of window time,
// [10k, 10k + 10) s; the left margin has a tick every second (a long one every 5 s, labelled in seconds), a mark every
// 10 frames, and a bar: grey outside [0, 60 s), orange within 0.3 s of either window edge. Written as
// <out>/slit-<first second>s.png, two columns per image, with their sha256 printed.
//
// With --frames: those source frames, whole, with the counting line drawn (one pixel, red), as <out>/frame-<n>.png:
// for edge (±0.3 s) and unclear-blob adjudication on the frames themselves.

import { trackingRange } from "@parallax/core";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { firstFrameAtMs, frameTimeMs } from "../src/frame-clock";
import { framesIn, validateSegment } from "../src/segment";
import { SpecTemplates } from "../src/spec-build";
import { parseRfc3339Ms } from "../src/time";
import { selectWindow } from "../src/window";

const COLUMN_S = 10;
const COLUMNS_PER_IMAGE = 2;
const YSCALE = 2;
const EDGE_MS = 300;
const GAP = 16;
const MARGIN = 44;

const { values } = parseArgs({
  options: {
    capture: { type: "string" },
    template: { type: "string" },
    start: { type: "string" },
    out: { type: "string" },
    frames: { type: "string" },
  },
});
if (!values.capture || !values.template || !values.start || !values.out) {
  console.error(
    "usage: slitscan.ts --capture <dir> --template <name> --start <RFC 3339> --out <dir> [--frames <n,n,...>]",
  );
  process.exit(64);
}
const templates = SpecTemplates.parse(
  await Bun.file(join(import.meta.dir, "../calibration/spec-templates.json")).json(),
);
const template = templates.find((t) => t.name === values.template);
if (!template) throw new Error(`no template ${values.template}`);
const spec = template.spec;
if (spec.metric.kind !== "line_crossing") throw new Error("a slit-scan follows a counting line");
const { rung } = spec.source;
const [W, H] = [rung.width, rung.height];
const startMs = parseRfc3339Ms(values.start);
const lengthMs = spec.window.lengthS * 1000;

// The window's segments, as the engine selects and validates them.
const Report = z.object({
  video: z.string(),
  segments: z.array(z.object({ sq: z.int().min(0), pdt: z.iso.datetime(), durationS: z.number().positive() })),
});
const report = Report.parse(await Bun.file(join(values.capture, "report.json")).json());
if (report.video !== template.camera)
  throw new Error(`the capture is of ${report.video}, the template's camera is ${template.camera}`);
const index = report.segments.map((s) => {
  const durMs = s.durationS * 1000;
  if (!Number.isInteger(durMs)) throw new Error(`sq ${s.sq}: ${s.durationS} s is not a whole number of ms`);
  return { sq: s.sq, pdtMs: Date.parse(s.pdt), durMs };
});
const sel = selectWindow(index, trackingRange(spec, startMs));
if (!sel.ok) throw new Error(`the capture does not hold the window: ${sel.reason}`);
const segments = sel.segments;
for (const s of segments) validateSegment(await Bun.file(join(values.capture, `${s.sq}.ts`)).bytes(), s, rung);
const frames = segments.reduce((n, s) => n + framesIn(s.durMs, rung.fps), 0);
const firstPdtMs = segments[0]!.pdtMs;
const clock = { offsetMs: firstPdtMs - startMs, fps: rung.fps };
/** Window time (ms) of a source frame, as the engine times it. */
const timeOf = (f: number) => frameTimeMs(clock, f);
/** The first source frame at or after window time t (ms). */
const frameAt = (tMs: number) => firstFrameAtMs(clock, tMs);
const input = `concat:${segments.map((s) => join(values.capture!, `${s.sq}.ts`)).join("|")}`;
console.log(
  `${report.video} window ${values.start}: sq ${segments[0]!.sq}..${segments.at(-1)!.sq}, ${frames} frames, ` +
    `frame 0 at PDT ${new Date(firstPdtMs).toISOString()} = window time ${timeOf(0)} ms`,
);
await mkdir(values.out, { recursive: true });

const sha256 = (b: Uint8Array) => new Bun.CryptoHasher("sha256").update(b).digest("hex");
async function writePng(file: string, rgb: Uint8Array, w: number, h: number) {
  const enc = Bun.spawn(
    ["ffmpeg", "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", `${w}x${h}`, "-i", "-", file],
    { stdin: "pipe" },
  );
  enc.stdin.write(rgb);
  await enc.stdin.end();
  if ((await enc.exited) !== 0) throw new Error(`png encode of ${file} failed`);
  return sha256(await Bun.file(file).bytes());
}

/** Every decoded frame of `filter`'s output, in order, `bytes` each. */
async function* decode(filter: string, bytes: number): AsyncGenerator<Uint8Array> {
  const proc = Bun.spawn(
    ["ffmpeg", "-v", "error", "-i", input, "-map", "0:v:0", "-fps_mode", "passthrough", "-vf", filter].concat([
      "-f",
      "rawvideo",
      "-pix_fmt",
      "rgb24",
      "-",
    ]),
    { stdout: "pipe" },
  );
  let buf = new Uint8Array(0);
  for await (const chunk of proc.stdout) {
    const next = new Uint8Array(buf.length + chunk.length);
    next.set(buf);
    next.set(chunk, buf.length);
    buf = next;
    while (buf.length >= bytes) {
      yield buf.slice(0, bytes);
      buf = buf.slice(bytes);
    }
  }
  if ((await proc.exited) !== 0) throw new Error("ffmpeg failed");
  if (buf.length) throw new Error("ffmpeg ended inside a frame");
}

// The counting line in pixels: P→Q, sampled at every pixel of its longer extent (nearest pixel).
const [x1, y1, x2, y2] = spec.metric.line.map((v, i) => (v * (i % 2 ? H : W)) / 10000) as [
  number,
  number,
  number,
  number,
];
const n = Math.round(Math.max(Math.abs(x2 - x1), Math.abs(y2 - y1))) + 1;
const points = Array.from({ length: n }, (_, i) => {
  const t = n === 1 ? 0 : i / (n - 1);
  return [Math.round(x1 + t * (x2 - x1)), Math.round(y1 + t * (y2 - y1))] as const;
});

if (values.frames) {
  const wanted = new Set(values.frames.split(",").map((s) => Number(s)));
  for (const f of wanted) if (!Number.isInteger(f) || f < 0 || f >= frames) throw new Error(`no frame ${f}`);
  let f = 0;
  for await (const rgb of decode("format=rgb24", W * H * 3)) {
    if (wanted.has(f)) {
      for (const [x, y] of points) rgb.set([255, 0, 0], (y * W + x) * 3);
      const file = join(values.out, `frame-${f}.png`);
      console.log(
        `${file}: frame ${f}, window time ${(timeOf(f) / 1000).toFixed(3)} s, sha256 ${await writePng(file, rgb, W, H)}`,
      );
    }
    f++;
  }
  if (f !== frames) throw new Error(`decoded ${f} frames, the segments hold ${frames}`);
  process.exit(0);
}

// The line's bounding box, decoded alone; each frame's row of the slit.
const bx = Math.min(...points.map((p) => p[0]));
const by = Math.min(...points.map((p) => p[1]));
const bw = Math.max(...points.map((p) => p[0])) - bx + 1;
const bh = Math.max(...points.map((p) => p[1])) - by + 1;
const slit: Uint8Array[] = [];
for await (const crop of decode(`format=rgb24,crop=${bw}:${bh}:${bx}:${by}`, bw * bh * 3)) {
  const row = new Uint8Array(n * 3);
  points.forEach(([x, y], i) =>
    row.set(crop.subarray(((y - by) * bw + x - bx) * 3, ((y - by) * bw + x - bx) * 3 + 3), i * 3),
  );
  slit.push(row);
}
if (slit.length !== frames) throw new Error(`decoded ${slit.length} frames, the segments hold ${frames}`);

// A 3×5 digit font (and a minus sign), drawn at scale 2.
const GLYPHS: Record<string, string> = {
  "0": "111101101101111",
  "1": "010110010010111",
  "2": "111001111100111",
  "3": "111001111001111",
  "4": "101101111001001",
  "5": "111100111001111",
  "6": "111100111101111",
  "7": "111001001001001",
  "8": "111101111101111",
  "9": "111101111001111",
  "-": "000000111000000",
};
const rows = COLUMN_S * rung.fps * YSCALE;
const firstColumn = Math.floor(timeOf(0) / (COLUMN_S * 1000));
const lastColumn = Math.floor(timeOf(frames - 1) / (COLUMN_S * 1000));
for (let c0 = firstColumn; c0 <= lastColumn; c0 += COLUMNS_PER_IMAGE) {
  const cols = Math.min(COLUMNS_PER_IMAGE, lastColumn - c0 + 1);
  const width = cols * (MARGIN + n) + (cols - 1) * GAP;
  const img = new Uint8Array(width * rows * 3).fill(255);
  const put = (x: number, y: number, rgb: readonly number[]) => {
    if (x >= 0 && x < width && y >= 0 && y < rows) img.set(rgb, (y * width + x) * 3);
  };
  const text = (s: string, x: number, y: number) =>
    [...s].forEach((ch, k) =>
      [...GLYPHS[ch]!].forEach((bit, i) => {
        if (bit === "1")
          for (let d = 0; d < 4; d++)
            put(x + k * 8 + (i % 3) * 2 + (d % 2), y + Math.floor(i / 3) * 2 + (d >> 1), [0, 0, 0]);
      }),
    );
  for (let k = 0; k < cols; k++) {
    const col = c0 + k;
    const left = k * (MARGIN + n + GAP);
    const t0 = col * COLUMN_S * 1000;
    // Row of frame f: its frame offset from the column's first frame (that of window time t0).
    const top = frameAt(t0);
    const rowOf = (f: number) => (f - top) * YSCALE;
    for (let f = Math.max(0, top); f < frames && timeOf(f) < t0 + COLUMN_S * 1000; f++) {
      const t = timeOf(f);
      const outside = t < 0 || t >= lengthMs;
      const edge = Math.abs(t) <= EDGE_MS || Math.abs(t - lengthMs) <= EDGE_MS;
      for (let dy = 0; dy < YSCALE; dy++) {
        const y = rowOf(f) + dy;
        for (let i = 0; i < n; i++) put(left + MARGIN + i, y, [...slit[f]!.subarray(i * 3, i * 3 + 3)]);
        for (let x = MARGIN - 6; x < MARGIN - 1; x++)
          put(left + x, y, edge ? [255, 140, 0] : outside ? [150, 150, 150] : [255, 255, 255]);
        if (f % 10 === 0) put(left + MARGIN - 8, y, [0, 0, 255]);
      }
    }
    for (let s = 0; s < COLUMN_S; s++) {
      const y = rowOf(frameAt(t0 + s * 1000));
      const long = (t0 / 1000 + s) % 5 === 0;
      for (let x = long ? 20 : 30; x < MARGIN - 8; x++) put(left + x, y, [0, 0, 0]);
      text(String(t0 / 1000 + s), left + 1, y + 2);
    }
  }
  const file = join(values.out, `slit-${c0 * COLUMN_S}s.png`);
  console.log(
    `${file}: window time [${c0 * COLUMN_S}, ${(c0 + cols) * COLUMN_S}) s, sha256 ${await writePng(file, img, width, rows)}`,
  );
}
console.log(
  `each image row pair is one source frame; a column's top row is the first frame at or after its first second; ` +
    `frame f is at window time floor((${firstPdtMs - startMs} * ${rung.fps} + 1000 f) / ${rung.fps}) ms; frame ${frameAt(0)} is the first at or after 0`,
);
