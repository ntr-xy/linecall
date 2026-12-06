// Specs built, never hand-edited: a spec template (calibration/spec-templates.json: everything but the view, fixed
// before calibration) plus the view calibration produced for the template's camera (the final report's `view`, or for
// test fixtures scripts/fixture-specs.ts). A lock file pins what was built: each template's spec hash and the view it
// got, the templates not built because their camera got no view (their feeds are not shipped), and the final
// calibration report the views came from (committed beside the lock, pinned by its sha256), so a test can re-derive
// every view and every unshipped template from that report, rebuild every locked spec, and compare (verifyLock).

import {
  encodeSpec,
  SpecDecode,
  SpecRung,
  SpecTemplate,
  SpecV1,
  SUPERSEDED_SPECS,
  type EncodedSpec,
  type Spec,
} from "@parallax/core";
import { readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { z } from "zod";

const name = z.string().regex(/^[a-z0-9-]+$/, "lowercase name");
/** A camera: the protocol target's video id (view-protocol.json), the key of its view in a calibration report. */
const camera = z.string().regex(/^[A-Za-z0-9_-]{11}$/, "a YouTube video id");

export const SpecTemplates = z
  .array(z.strictObject({ name, camera, spec: SpecTemplate }))
  .min(1)
  .refine((ts) => new Set(ts.map((t) => t.name)).size === ts.length, "template names must be distinct");
export type SpecTemplates = z.output<typeof SpecTemplates>;

const Hex64 = z.string().regex(/^[0-9a-f]{64}$/);

/** The final calibration report's file name, beside the lock it gave (build-specs.ts copies the report there). */
export const REPORT_FILE = "view-calibration-report.json";

export const SpecsLock = z.strictObject({
  /** Repository-relative directory holding the specs (<hash>.json) and their blobs (blobs/<sha256>.bin). */
  dir: z.string().min(1),
  /**
   * The final calibration report the views came from: its repository-relative path and the sha256 of its bytes. Null
   * for the test fixture specs, whose views scripts/fixture-specs.ts builds in-sample (no report).
   */
  report: z.strictObject({ path: z.string().min(1), sha256: Hex64 }).nullable(),
  specs: z.array(z.strictObject({ name, camera, spec: z.string().regex(/^[0-9a-f]{64}$/), view: SpecV1.shape.view })),
  /** The templates not built: their camera got no view in the final report, so their feeds are not shipped. */
  unshipped: z.array(z.strictObject({ name, camera })),
});
export type SpecsLock = z.output<typeof SpecsLock>;

export type BuiltSpec = { name: string; camera: string; encoded: EncodedSpec };

/** Every template with its camera's view: refused if a template's camera has no view. */
export function buildSpecs(templates: SpecTemplates, views: ReadonlyMap<string, Spec["view"]>): BuiltSpec[] {
  return templates.map((t) => {
    const view = views.get(t.camera);
    if (view === undefined) throw new Error(`template ${t.name}: no view for camera ${t.camera}`);
    return { name: t.name, camera: t.camera, encoded: encodeSpec({ ...t.spec, view }) };
  });
}

/** The lock of built specs stored in `dir`, their views from `report` (null: test fixtures), and the templates not built. */
export const lockOf = (
  dir: string,
  report: SpecsLock["report"],
  built: readonly BuiltSpec[],
  unshipped: SpecsLock["unshipped"],
): SpecsLock => ({
  dir,
  report,
  specs: built.map((b) => ({ name: b.name, camera: b.camera, spec: b.encoded.hash, view: b.encoded.spec.view })),
  unshipped: unshipped.map(({ name, camera }) => ({ name, camera })),
});

/** The templates whose camera has a view in `views` (built), and the others (unshipped). */
export function shippedOf(
  templates: SpecTemplates,
  views: ReadonlyMap<string, Spec["view"]>,
): { shipped: SpecTemplates; unshipped: SpecsLock["unshipped"] } {
  return {
    shipped: templates.filter((t) => views.has(t.camera)),
    unshipped: templates.filter((t) => !views.has(t.camera)).map(({ name, camera }) => ({ name, camera })),
  };
}
/** A calibration report that cannot give the specs (build-specs.ts exits 65). */
export class BuildRefusal extends Error {
  override name = "BuildRefusal";
}

/** What building reads of a calibration report (view-calibration-report.ts CalibrationReport). */
export const ReportForBuild = z.object({
  status: z.enum(["provisional", "final"]),
  /** The protocol file as calibration read it: its text and the sha256 of its bytes (view-calibration-report.ts). */
  protocol: z.object({ sha256: z.string(), text: z.string() }),
  read: z.strictObject({ rung: SpecRung, decode: SpecDecode }),
  cameras: z.array(z.object({ name: z.string(), video: z.string(), view: SpecV1.shape.view.nullable() })),
});
export type ReportForBuild = z.output<typeof ReportForBuild>;

/** The protocol a report must have been written under: the sha256s TRACKER-DECISIONS.md records, the file's bytes. */
export type ProtocolBinding = { recorded: readonly string[]; protocol: Uint8Array };

const sha256Of = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
const sameBytes = (a: Uint8Array, b: Uint8Array) => Buffer.compare(a, b) === 0;

/**
 * The view of each template's camera that has one (both its checks passed) from a calibration report; a camera whose
 * view is null gets none, and its templates are not built (shippedOf). Refused (BuildRefusal) unless the report is
 * final, was written under the protocol whose sha256 TRACKER-DECISIONS.md records last (`bound.recorded`), embeds that
 * protocol's text hashing to the sha256 it claims and equal to the committed protocol file (`bound.protocol`), read its
 * windows exactly as every template reads (rung and decode), has every template's camera, and gives at least one a
 * view.
 */
export function viewsFromReport(
  report: ReportForBuild,
  bound: ProtocolBinding,
  templates: SpecTemplates,
): Map<string, Spec["view"]> {
  if (report.status !== "final") throw new BuildRefusal(`the report is ${report.status}, not final`);
  const last = bound.recorded[bound.recorded.length - 1];
  if (report.protocol.sha256 !== last)
    throw new BuildRefusal(`the report's protocol ${report.protocol.sha256} is not the last recorded one, ${last}`);
  const embedded = new TextEncoder().encode(report.protocol.text);
  if (sha256Of(embedded) !== report.protocol.sha256)
    throw new BuildRefusal(
      `the report's embedded protocol text has sha256 ${sha256Of(embedded)}, not ${report.protocol.sha256}`,
    );
  if (!sameBytes(embedded, bound.protocol))
    throw new BuildRefusal("the report's embedded protocol text is not the committed protocol file");
  const views = new Map<string, Spec["view"]>();
  for (const t of templates) {
    const read = { rung: t.spec.source.rung, decode: t.spec.decode };
    if (!Bun.deepEquals(read, report.read, true))
      throw new BuildRefusal(
        `template ${t.name} reads ${JSON.stringify(read)}; the report read ${JSON.stringify(report.read)}`,
      );
    const camera = report.cameras.find((c) => c.video === t.camera);
    if (!camera) throw new BuildRefusal(`template ${t.name}: the report has no camera ${t.camera}`);
    if (camera.view) views.set(t.camera, camera.view);
  }
  if (!views.size) throw new BuildRefusal("no template's camera passed both checks: nothing to build");
  return views;
}

/** A committed lock that does not agree with the repository. */
export class LockMismatch extends Error {
  override name = "LockMismatch";
}

/**
 * The files of a specs directory (dotfiles aside, as the repository test of specs/ lists it) that are neither a spec
 * the lock names (`locked`, by hash), a superseded spec, nor the lock file itself (`lockFile`, absolute; the test
 * fixture lock lives among its specs).
 */
export async function unlockedSpecs(dir: string, locked: ReadonlySet<string>, lockFile?: string): Promise<string[]> {
  const files = (await readdir(dir, { withFileTypes: true }))
    .filter((e) => e.isFile() && !e.name.startsWith("."))
    .map((e) => e.name);
  return files.filter((f) => {
    if (lockFile !== undefined && resolve(dir, f) === resolve(lockFile)) return false;
    const hash = f.endsWith(".json") ? f.slice(0, -".json".length) : null;
    return hash === null || !(locked.has(hash) || hash in SUPERSEDED_SPECS);
  });
}

/**
 * The lock at `lockFile` (repository-relative), refused (LockMismatch, or BuildRefusal from viewsFromReport) unless it
 * agrees with the repository `repo`: its report, if any, has the pinned sha256 and gives exactly the lock's views and
 * unshipped templates (viewsFromReport under `bound`, shippedOf); every unshipped entry is a template whose camera has
 * no locked spec, and every other template is locked; every locked spec rebuilds from its template and view to its
 * hash, and its file holds exactly those bytes; every view blob is present; and the lock's directory holds no other
 * file but superseded specs (unlockedSpecs).
 */
export async function verifyLock(
  repo: string,
  lockFile: string,
  templates: SpecTemplates,
  bound: ProtocolBinding,
): Promise<SpecsLock> {
  const lock = SpecsLock.parse(await Bun.file(join(repo, lockFile)).json());
  if (lock.report) {
    const bytes = await Bun.file(join(repo, lock.report.path)).bytes();
    if (sha256Of(bytes) !== lock.report.sha256)
      throw new LockMismatch(`the report ${lock.report.path} has sha256 ${sha256Of(bytes)}, not ${lock.report.sha256}`);
    const report = ReportForBuild.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
    const views = viewsFromReport(report, bound, templates);
    const { shipped, unshipped } = shippedOf(templates, views);
    const derived = lockOf(lock.dir, lock.report, buildSpecs(shipped, views), unshipped);
    if (!Bun.deepEquals(derived, lock, true))
      throw new LockMismatch(`the report ${lock.report.path} does not give the lock's views and unshipped templates`);
  }
  const lockedViews = new Map(lock.specs.map((s) => [s.camera, s.view]));
  const { shipped, unshipped } = shippedOf(templates, lockedViews);
  const built = buildSpecs(shipped, lockedViews);
  if (!Bun.deepEquals(lockOf(lock.dir, lock.report, built, unshipped), lock, true))
    throw new LockMismatch(
      "the lock's specs and unshipped templates do not rebuild from the templates and their views to its hashes",
    );
  for (const b of built) {
    const file = Bun.file(join(repo, lock.dir, `${b.encoded.hash}.json`));
    if (!(await file.exists()) || !sameBytes(await file.bytes(), b.encoded.bytes))
      throw new LockMismatch(`${lock.dir}/${b.encoded.hash}.json is not the bytes of ${b.name}`);
    const { identity, aim } = b.encoded.spec.view;
    for (const sha of [identity.mask, identity.reference, aim.reference])
      if (!(await Bun.file(join(repo, lock.dir, "blobs", `${sha}.bin`)).exists()))
        throw new LockMismatch(`${lock.dir}/blobs/${sha}.bin is missing`);
  }
  const locked = new Set(lock.specs.map((s) => s.spec));
  const stray = await unlockedSpecs(join(repo, lock.dir), locked, join(repo, lockFile));
  if (stray.length) throw new LockMismatch(`${lock.dir} holds files the lock does not name: ${stray.join(", ")}`);
  return lock;
}
