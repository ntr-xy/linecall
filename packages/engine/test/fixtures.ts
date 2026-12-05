// Golden fixtures: captured windows, the detections the engine produced on them, and what those must give.
//
// - Segments are large and not committed. golden.json pins every segment by sha256. `scripts/fixtures.ts
//   materialize` fills test/.segments/<window>/ (a capture directory) either from a content-addressed store
//   (`--store <dir or https base>`, file <base>/<sha256>) or by searching directories for <sq>.ts files
//   (`--from <dir>`, e.g. the spike captures); every byte is hash-checked. `scripts/fixtures.ts pack --out <dir>`
//   writes the store from materialized windows, for hosting.
// - Detection dumps (test/dumps/*.jsonl.gz, committed) are the engine's own detector candidates on each window for
//   each model (scripts/dump-detections.ts runs the full engine). src/replay.ts replays them in seconds.
// - golden.json's runs (scripts/golden.ts, replay only) pin what the engine gives on each window for each model and
//   tracker. They are not hand truth: golden.json lists each window's hand count and the primary configuration's
//   known errors against it, and the tests check that list, never equality with the hand count.
// - ORT's floats differ across CPUs, so the dumps pin one platform; the slow golden test refuses another.
// Tests fail, never skip, when fixtures are absent or altered.

import { SourceLocatorJson } from "@parallax/core";
import { join } from "node:path";
import { z } from "zod";
import { CaptureIndex } from "../src/directory-source";

const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/);
const nat = z.int().min(0);
const dir = z.union([z.literal(1), z.literal(-1)]);
const events = z.array(z.strictObject({ tMs: nat, track: nat, dir, cls: nat }));

const GoldenWindow = z.strictObject({
  name: z.string().regex(/^[a-z0-9-]+$/),
  source: SourceLocatorJson,
  startMs: nat,
  /** Where the segment bytes come from. */
  provenance: z.string(),
  segments: z.array(z.strictObject({ sq: nat, pdtMs: nat, durMs: z.int().min(1), sha256: sha256Hex })),
  /** The hand count: every crossing (down = toward the camera = dir +1), with where it comes from. */
  handTruth: z.strictObject({
    source: z.string(),
    value: nat,
    down: nat,
    up: nat,
    events: z.array(z.strictObject({ tMs: z.int(), dir })),
  }),
});
export type GoldenWindow = z.output<typeof GoldenWindow>;

const Run = z.strictObject({
  window: z.string(),
  /** test/dumps/<file>: the detector candidates this run replays. */
  dump: z.string().regex(/^[a-z0-9-]+\.jsonl\.gz$/),
  dumpSha256: sha256Hex,
  /** Its rows' sha256 (src/replay.ts loadDump): the detections, whatever the header. */
  rowsSha256: sha256Hex,
  tracker: z.enum(["greedy_iou_v1", "greedy_iou_v2"]),
  value: nat,
  down: nat,
  up: nat,
  events,
  /** Its differences from the hand count (src/replay.ts compareToTruth). */
  errors: z.array(z.strictObject({ kind: z.enum(["miss", "extra", "wrong_direction"]), tMs: z.int(), dir })),
});
export type Run = z.infer<typeof Run>;

export const Golden = z.strictObject({
  provenance: z.string(),
  /** `${process.platform}-${process.arch}` the dumps were produced on. */
  platform: z.string(),
  /** specs/<primary>.json: the spec under review; the slow test re-runs it on every window. */
  primary: sha256Hex,
  /** The spec each model's dumps were made under (detections do not depend on the tracker). */
  dumpSpecs: z.record(z.string(), sha256Hex),
  windows: z.array(GoldenWindow),
  runs: z.array(Run),
  /** The primary configuration's errors against the hand count, explained. Must equal its run's errors. */
  knownErrors: z.array(
    z.strictObject({
      window: z.string(),
      kind: z.enum(["miss", "extra", "wrong_direction"]),
      tMs: z.int(),
      dir,
      cause: z.string(),
    }),
  ),
});
export type Golden = z.output<typeof Golden>;

export const GOLDEN_FILE = join(import.meta.dir, "golden.json");
export const SEGMENTS_DIR = join(import.meta.dir, ".segments");
export const DUMPS_DIR = join(import.meta.dir, "dumps");
export const SPECS_DIR = join(import.meta.dir, "../../../specs");
export const MATERIALIZE =
  "bun packages/engine/scripts/fixtures.ts materialize --store <dir or https base> (or --from <capture dir>...)";

export const loadGolden = async (): Promise<Golden> => Golden.parse(await Bun.file(GOLDEN_FILE).json());

export const windowDir = (w: GoldenWindow) => join(SEGMENTS_DIR, w.name);

export const specFile = (hash: string) => join(SPECS_DIR, `${hash}.json`);

export const dumpFile = (name: string) => join(DUMPS_DIR, name);

export const sha256 = (b: Uint8Array | string) => new Bun.CryptoHasher("sha256").update(b).digest("hex");

/** The capture index a materialized window must have. */
export const captureIndexOf = (w: GoldenWindow): CaptureIndex => ({
  source: w.source,
  segments: w.segments.map(({ sq, pdtMs, durMs }) => ({ sq, pdtMs, durMs })),
});

/**
 * Throws, saying how to fix it, unless the window is materialized with exactly the pinned bytes. Returns its
 * capture directory.
 */
export async function verifiedWindowDir(w: GoldenWindow): Promise<string> {
  const dir = windowDir(w);
  const problems: string[] = [];
  const index = Bun.file(join(dir, "index.json"));
  if (!(await index.exists())) problems.push("index.json absent");
  else if (JSON.stringify(CaptureIndex.parse(await index.json())) !== JSON.stringify(captureIndexOf(w)))
    problems.push("index.json differs from golden.json");
  for (const s of w.segments) {
    const f = Bun.file(join(dir, `${s.sq}.ts`));
    if (!(await f.exists())) problems.push(`${s.sq}.ts absent`);
    else if (sha256(await f.bytes()) !== s.sha256) problems.push(`${s.sq}.ts has the wrong sha256`);
  }
  if (problems.length)
    throw new Error(
      `golden fixture ${w.name} is not materialized in ${dir} (${problems.slice(0, 3).join("; ")}${problems.length > 3 ? "; …" : ""}).\n` +
        `Run: ${MATERIALIZE}`,
    );
  return dir;
}
