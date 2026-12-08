// Traces a camera's view into the line drawing the CRT's LINE switch shows (src/ui/LineView.tsx), from the very
// pictures a verifier counted, so it lines up with the live picture by construction and no one draws it by hand:
//
//   bun run scene <feed> --verifier <a verifier's data dir, e.g. ~/.parallax/v3/verifier/a>
//
// 1. Takes the feed's rounds under its newest spec from the verifier's database (read only), and from each round's
//    archived segments (<dir>/archive/<round>: the spec's rendition, exactly what the engine counted) one frame, and
//    keeps each pixel's median over them: the minutes are spread over the camera's hours, so people and traffic (cars
//    queued at a red light included) are elsewhere in most of them and drop out, and the street stays. The median is
//    stretched to the full brightness range, since the camera's hours are mostly Tokyo's night.
// 2. Splits that picture into three layers, in the frame's 1600×900 (the spec's ten-thousandths, scaled):
//      paint      road paint (lane lines, arrows, crosswalks): inside the camera's road outline, a pixel brighter
//                 than the road around it (local contrast, so sun and shade do not matter) and not coloured;
//      landmarks  that paint inside the boxes of the landmarks the line is named by (Kabukicho's yellow X marks);
//      structure  the strong edges of everything else (buildings, trees, poles), outside the broadcaster's overlays;
//    and traces each with potrace into filled vector paths, dropping specks.
// 3. Writes src/ui/scenes/<feed>.json: the paths, and where and when they were traced from. Commit it; rerun when the
//    camera's view changes (a new spec's view check is the sign).
//
// Needs ffmpeg and potrace on the PATH. The frames stay in a temporary directory that is removed after.
import { Database } from "bun:sqlite";
import { existsSync, readdirSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { SceneData } from "../src/ui/scenes";

const W = 1600;
const H = 900;

/** A rectangle, in ten-thousandths of the frame: x, y, width, height. */
type Box = [number, number, number, number];

/** What is where in a camera's view, in ten-thousandths of the frame (as the spec's line). */
type Layout = {
  /** The road's outline: only paint inside it is paint. */
  road: [number, number][];
  /** Landmarks the line is named by: paint inside them is drawn as the landmark. */
  landmarks: Box[];
  /** The broadcaster's overlays (a weather card): nothing there is part of the street. */
  overlays: Box[];
};

const LAYOUTS: Record<string, Layout> = {
  "tokyo-yasukuni": {
    // Yasukuni-dori from the near edge of the picture to the far cross street.
    road: [
      [3750, 2478],
      [9944, 2478],
      [9944, 4233],
      [7994, 4233],
      [7994, 5133],
      [7763, 5133],
      [7831, 10000],
      [2625, 10000],
      [4431, 5133],
      [4338, 4233],
      [3750, 4233],
    ],
    // The two yellow markings either side of the median, just above the counting line. They differ: the left one is an
    // arrow over an X, the right one an X over a U-turn mark; each box takes the whole group.
    landmarks: [
      [5050, 6900, 400, 700],
      [6050, 7050, 400, 800],
    ],
    // The weather card in the top left corner.
    overlays: [[0, 0, 1500, 2167]],
  },
};

/**
 * Paint stands out from the road around it (a box of this radius) by this share of that road's luminance (so it holds
 * by day and under street lights at night), by PAINT_MIN_CONTRAST at least, and is this grey at most.
 */
const PAINT_RADIUS = 18;
const PAINT_CONTRAST = 0.22;
const PAINT_MIN_CONTRAST = 10;
const PAINT_MAX_CHROMA = 80;
/** Edges (ffmpeg's Canny) of the picture blurred by this sigma, between these thresholds. */
const EDGES = "gblur=sigma=1.2,edgedetect=low=0.1:high=0.25";
/** potrace drops shapes smaller than this many pixels, per layer. */
const SPECKS = { structure: 60, paint: 20, landmarks: 4 } as const;

/** The fewest rounds a median is taken over (fewer leave traffic in it), and the most (ffmpeg's tmedian window). */
const MIN_ROUNDS = 15;
const MAX_ROUNDS = 255;

const { values, positionals } = parseArgs({
  args: Bun.argv.slice(2),
  options: { verifier: { type: "string" } },
  allowPositionals: true,
});
const feed = positionals[0];
const layout = feed ? LAYOUTS[feed] : undefined;
if (!feed || !layout || !values.verifier)
  throw new Error(`usage: bun run scene <feed> --verifier <verifier data dir>; feeds: ${Object.keys(LAYOUTS)}`);
const verifierDir = values.verifier;

/** Runs a command, returning its stdout's bytes; throws with its stderr when it fails. */
function runBytes(cmd: string[]): Uint8Array {
  const p = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe" });
  if (p.exitCode !== 0) throw new Error(`${cmd[0]} failed: ${p.stderr.toString().trim()}`);
  return new Uint8Array(p.stdout);
}
const run = (cmd: string[]) => new TextDecoder().decode(runBytes(cmd));

const px = (v: number, size: number) => Math.round((v / 10_000) * size);
const inBox = (x: number, y: number, [bx, by, bw, bh]: Box) =>
  x >= px(bx, W) && x < px(bx + bw, W) && y >= px(by, H) && y < px(by + bh, H);
function inPolygon(x: number, y: number, polygon: [number, number][]): boolean {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const [xi, yi] = [px(polygon[i]![0], W), px(polygon[i]![1], H)];
    const [xj, yj] = [px(polygon[j]![0], W), px(polygon[j]![1], H)];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** Each pixel's mean luminance over the box of PAINT_RADIUS around it (an integral image). */
function localMean(lum: Float64Array): (x: number, y: number) => number {
  const sums = new Float64Array((W + 1) * (H + 1));
  for (let y = 0; y < H; y++) {
    let row = 0;
    for (let x = 0; x < W; x++) {
      row += lum[y * W + x]!;
      sums[(y + 1) * (W + 1) + x + 1] = sums[y * (W + 1) + x + 1]! + row;
    }
  }
  return (x, y) => {
    const [x0, y0] = [Math.max(0, x - PAINT_RADIUS), Math.max(0, y - PAINT_RADIUS)];
    const [x1, y1] = [Math.min(W, x + PAINT_RADIUS + 1), Math.min(H, y + PAINT_RADIUS + 1)];
    const at = (cx: number, cy: number) => sums[cy * (W + 1) + cx]!;
    return (at(x1, y1) - at(x1, y0) - at(x0, y1) + at(x0, y0)) / ((x1 - x0) * (y1 - y0));
  };
}

/** Traces a bitmap (1 = ink) into one SVG path, in potrace's y-up frame (SceneData's `transform` flips it). */
async function trace(dir: string, name: string, ink: Uint8Array, specks: number): Promise<string> {
  const rowBytes = Math.ceil(W / 8);
  const body = new Uint8Array(rowBytes * H);
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) if (ink[y * W + x]) body[y * rowBytes + (x >> 3)]! |= 0x80 >> (x & 7);
  const header = new TextEncoder().encode(`P4\n${W} ${H}\n`);
  const pbm = join(dir, `${name}.pbm`);
  await writeFile(pbm, Buffer.concat([header, body]));
  const svg = run(["potrace", "-s", "-t", String(specks), "-O", "0.6", "-u", "1", "--flat", "-o", "-", pbm]);
  return [...svg.matchAll(/ d="([^"]+)"/g)].map((m) => m[1]).join(" ");
}

const dir = await mkdtemp(join(tmpdir(), "linecall-scene-"));
try {
  // The feed's rounds under its newest spec whose segments are still archived, newest first.
  const db = new Database(join(verifierDir, "verifier.sqlite"), { readonly: true });
  const rows = db
    .query(
      `SELECT round, window_start, spec_hash FROM rounds WHERE feed_name = ?1
       AND spec_hash = (SELECT spec_hash FROM rounds WHERE feed_name = ?1 ORDER BY window_start DESC LIMIT 1)
       ORDER BY window_start DESC`,
    )
    .all(feed) as { round: string; window_start: number; spec_hash: string }[];
  db.close();
  const rounds = rows
    .filter((r) => existsSync(join(verifierDir, "archive", r.round)))
    .slice(0, MAX_ROUNDS)
    .reverse();
  if (rounds.length < MIN_ROUNDS)
    throw new Error(`${rounds.length} archived rounds of ${feed}: a clean median needs ${MIN_ROUNDS} or more`);
  // One frame from each: the first of its middle segment.
  for (const [i, r] of rounds.entries()) {
    const segments = readdirSync(join(verifierDir, "archive", r.round))
      .filter((f) => f.endsWith(".ts"))
      .sort((a, b) => Number.parseInt(a) - Number.parseInt(b));
    const middle = segments[Math.floor(segments.length / 2)];
    if (!middle) throw new Error(`round ${r.round} has no archived segments`);
    run(
      ["ffmpeg", "-nostdin", "-loglevel", "error", "-i", join(verifierDir, "archive", r.round, middle)].concat([
        "-frames:v",
        "1",
        "-vf",
        `scale=${W}:${H}`,
        "-y",
        join(dir, `round-${String(i).padStart(3, "0")}.png`),
      ]),
    );
  }
  const median = join(dir, "median.png");
  run(
    ["ffmpeg", "-nostdin", "-loglevel", "error", "-framerate", "1", "-i", join(dir, "round-%03d.png")].concat([
      "-vf",
      // The median, then stretched to the full range: night pictures are dim, and the thresholds below assume range.
      `tmedian=radius=${Math.floor((rounds.length - 1) / 2)},normalize=smoothing=0:independence=0`,
      "-frames:v",
      "1",
      "-y",
      median,
    ]),
  );
  if (!(await Bun.file(median).exists())) throw new Error("ffmpeg gave no median picture");
  const raw = (filters: string, format: "rgb24" | "gray") =>
    runBytes(
      ["ffmpeg", "-nostdin", "-loglevel", "error", "-i", median, "-vf", filters].concat([
        "-f",
        "rawvideo",
        "-pix_fmt",
        format,
        "-",
      ]),
    );
  const rgb = raw("null", "rgb24");
  const edges = raw(EDGES, "gray");
  if (rgb.length !== W * H * 3 || edges.length !== W * H) throw new Error("ffmpeg did not give a 1600×900 picture");

  const lum = new Float64Array(W * H);
  for (let p = 0; p < W * H; p++) lum[p] = 0.299 * rgb[p * 3]! + 0.587 * rgb[p * 3 + 1]! + 0.114 * rgb[p * 3 + 2]!;
  const around = localMean(lum);
  const ink = { structure: new Uint8Array(W * H), paint: new Uint8Array(W * H), landmarks: new Uint8Array(W * H) };
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) {
      const p = y * W + x;
      if (layout.overlays.some((b) => inBox(x, y, b))) continue;
      const [r, g, b] = [rgb[p * 3]!, rgb[p * 3 + 1]!, rgb[p * 3 + 2]!];
      const isPaint =
        inPolygon(x, y, layout.road) &&
        lum[p]! - around(x, y) > Math.max(PAINT_MIN_CONTRAST, PAINT_CONTRAST * around(x, y)) &&
        Math.max(r, g, b) - Math.min(r, g, b) < PAINT_MAX_CHROMA;
      if (isPaint) (layout.landmarks.some((box) => inBox(x, y, box)) ? ink.landmarks : ink.paint)[p] = 1;
      if (edges[p]! > 0) ink.structure[p] = 1;
    }

  const scene: SceneData = {
    feed,
    spec: rounds[0]!.spec_hash,
    rounds: rounds.length,
    from: new Date(rounds[0]!.window_start * 1000).toISOString(),
    to: new Date(rounds[rounds.length - 1]!.window_start * 1000).toISOString(),
    transform: `translate(0 ${H}) scale(1 -1)`,
    structure: await trace(dir, "structure", ink.structure, SPECKS.structure),
    paint: await trace(dir, "paint", ink.paint, SPECKS.paint),
    landmarks: await trace(dir, "landmarks", ink.landmarks, SPECKS.landmarks),
  };
  const out = new URL(`../src/ui/scenes/${feed}.json`, import.meta.url);
  await writeFile(out, `${JSON.stringify(scene, null, 2)}\n`);
  console.log(`wrote ${out.pathname}: ${Object.values(scene).join("").length} bytes of paths`);
} finally {
  await rm(dir, { recursive: true, force: true });
}
