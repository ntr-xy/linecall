// Golden fixtures: captured windows, the detections the engine produced on them, and what those must give.
//
// - Segments are large and not committed. golden.json pins every segment by sha256. `scripts/fixtures.ts
//   materialize` fills test/.segments/<window>/ (a capture directory) either from a content-addressed store
//   (`--store <dir or https base>`, file <base>/<sha256>) or by searching directories for <sq>.ts files
//   (`--from <dir>`, e.g. the spike captures); every byte is hash-checked. `scripts/fixtures.ts pack --out <dir>`
//   writes the store from materialized windows, for hosting.
// - Detection dumps (test/dumps/*.jsonl.gz, committed) are the engine's own detector candidates on each window for
//   each model (scripts/dump-detections.ts runs the full engine), keyed by the detection recipe of the spec they were
//   made under. src/replay.ts replays them in seconds under any spec of that recipe.
// - The specs: golden.json's `lock` (src/spec-build.ts SpecsLock) holds each model's spec, built from its template
//   (calibration/spec-templates.json) and a view: before calibration the test fixture specs (scripts/fixture-specs.ts,
//   test/specs/), after it the calibrated ones (calibration/specs.lock.json, specs/).
// - golden.json's runs (scripts/golden.ts, replay only) pin what the engine gives on each window for each model and
//   tracker. They are not hand truth: golden.json lists each window's hand count and the primary configuration's
//   known errors against it, and the tests check that list, never equality with the hand count.
// - ORT's floats differ across CPUs, so the dumps pin one platform; the slow golden test refuses another.
// Tests fail, never skip, when fixtures are absent or altered.

import { decodeSpec, detectionRecipeHash, SourceLocatorJson, type EncodedSpec } from "@parallax/core";
import { join } from "node:path";
import { z } from "zod";
import { CaptureIndex } from "../src/directory-source";
import { SpecsLock, SpecTemplates } from "../src/spec-build";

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
  /** The repository-relative lock file holding every model's spec. */
  lock: z.string().min(1),
  /** The model of the spec under review; the slow test re-runs it on every window. */
  primary: z.string(),
  /**
   * Per model (the dumps' file suffix): its template (the lock's name), the detection recipe its dumps were made
   * under, and its spec in the lock.
   */
  models: z.record(z.string(), z.strictObject({ template: z.string(), recipe: sha256Hex, spec: sha256Hex })),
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
export const REPO = join(import.meta.dir, "../../..");
export const TEMPLATES_FILE = join(import.meta.dir, "../calibration/spec-templates.json");
export const MATERIALIZE =
  "bun packages/engine/scripts/fixtures.ts materialize --store <dir or https base> (or --from <capture dir>...)";

export const loadGolden = async (): Promise<Golden> => Golden.parse(await Bun.file(GOLDEN_FILE).json());

/** Only golden.json's windows (what the fixture specs are built from, before the lock exists). */
export const loadGoldenWindows = async (): Promise<GoldenWindow[]> =>
  z.object({ windows: z.array(GoldenWindow) }).parse(await Bun.file(GOLDEN_FILE).json()).windows;

/** The template of a golden window's camera (calibration/spec-templates.json): how its segments are read. */
export async function templateOf(w: GoldenWindow): Promise<SpecTemplates[number]> {
  const templates = SpecTemplates.parse(await Bun.file(TEMPLATES_FILE).json());
  const t = templates.find((x) => x.camera === w.source.id);
  if (!t) throw new Error(`no spec template for ${w.name}'s camera ${w.source.id}`);
  return t;
}

export const windowDir = (w: GoldenWindow) => join(SEGMENTS_DIR, w.name);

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

export type GoldenSpecs = {
  lock: SpecsLock;
  /** The lock's directory of view blobs. */
  blobsDir: string;
  /** Each model's spec. */
  models: Map<string, EncodedSpec>;
  primary: EncodedSpec;
};

/**
 * Each model's spec from golden.json's lock: refused unless the lock holds it under the model's template, the spec
 * file decodes to its hash, and its detection recipe is the model's.
 */
export async function goldenSpecs(golden: Golden): Promise<GoldenSpecs> {
  const lock = SpecsLock.parse(await Bun.file(join(REPO, golden.lock)).json());
  const models = new Map<string, EncodedSpec>();
  for (const [model, m] of Object.entries(golden.models)) {
    const locked = lock.specs.find((s) => s.name === m.template);
    if (locked?.spec !== m.spec)
      throw new Error(`model ${model}: the lock has ${m.template} as ${locked?.spec}, not ${m.spec}`);
    const encoded = decodeSpec(await Bun.file(join(REPO, lock.dir, `${m.spec}.json`)).bytes());
    if (encoded.hash !== m.spec) throw new Error(`model ${model}: spec file ${m.spec}.json hashes to ${encoded.hash}`);
    if (detectionRecipeHash(encoded.spec) !== m.recipe)
      throw new Error(`model ${model}: its spec's detection recipe is not ${m.recipe}`);
    models.set(model, encoded);
  }
  const primary = models.get(golden.primary);
  if (!primary) throw new Error(`the primary model ${golden.primary} has no spec`);
  return { lock, blobsDir: join(REPO, lock.dir, "blobs"), models, primary };
}

/** The model of a dump file (`<window>-<model>.jsonl.gz`). */
export const modelOfDump = (file: string) => file.replace(/^.*-(\d+x\d+)\.jsonl\.gz$/, "$1");
