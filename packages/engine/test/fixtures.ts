// Golden fixtures: captured windows the engine must read to exact, known Readings.
//
// Segment files are large and not committed. golden.json pins each window's segments by sha256; `bun
// packages/engine/scripts/fixtures.ts materialize --from <dir>...` copies matching files from wherever they are
// (today: the spike S1 capture directories) into test/.segments/<window>/ as a capture directory, verifying every
// hash. Tests refuse to run on absent or altered segments.

import { join } from "node:path";
import { z } from "zod";
import { CaptureIndex } from "../src/directory-source";

const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/);
const nat = z.int().min(0);
const events = z.array(z.strictObject({ tMs: nat, track: nat, dir: z.union([z.literal(1), z.literal(-1)]), cls: nat }));

const GoldenWindow = z.strictObject({
  name: z.string().regex(/^[a-z0-9-]+$/),
  video: z.string(),
  startMs: nat,
  /** Where the segment bytes come from. */
  provenance: z.string(),
  segments: z.array(z.strictObject({ sq: nat, pdtMs: nat, durMs: z.int().min(1), sha256: sha256Hex })),
  /** What the engine must produce: asserted exactly. */
  expected: z.strictObject({
    evidenceRoot: sha256Hex,
    value: nat,
    events,
  }),
  /**
   * The spike pipeline's events on the same capture (float math, tMs floored from its interpolated frame). The
   * expected events must be the same vehicles (track, dir, cls) within Golden.spikeToleranceMs.
   */
  spikeEvents: events,
  /** Hand counts reported for this window that the pipeline has not been shown to reproduce. Not asserted. */
  unconfirmedClaim: z
    .strictObject({ value: nat, dirMinus1: nat.optional(), dirPlus1: nat.optional(), source: z.string() })
    .optional(),
});
export type GoldenWindow = z.infer<typeof GoldenWindow>;

export const Golden = z.strictObject({
  /** specs/<spec>.json */
  spec: sha256Hex,
  provenance: z.string(),
  /** Largest |expected − spike| event time allowed: the engine quantizes boxes to frame units, the spike did not. */
  spikeToleranceMs: nat,
  windows: z.array(GoldenWindow),
});
export type Golden = z.infer<typeof Golden>;

export const GOLDEN_FILE = join(import.meta.dir, "golden.json");
export const SEGMENTS_DIR = join(import.meta.dir, ".segments");
export const MATERIALIZE = "bun packages/engine/scripts/fixtures.ts materialize --from <capture dir>...";

export const loadGolden = async (): Promise<Golden> => Golden.parse(await Bun.file(GOLDEN_FILE).json());

export const windowDir = (w: GoldenWindow) => join(SEGMENTS_DIR, w.name);

export const specFile = (g: Golden) => join(import.meta.dir, "../../../specs", `${g.spec}.json`);

export const sha256 = (b: Uint8Array) => new Bun.CryptoHasher("sha256").update(b).digest("hex");

/** The capture index a materialized window must have. */
export const captureIndexOf = (w: GoldenWindow): CaptureIndex => ({
  video: w.video,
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
