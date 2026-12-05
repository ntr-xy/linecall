// Specs built, never hand-edited: a spec template (calibration/spec-templates.json: everything but the view, fixed
// before calibration) plus the view calibration produced for the template's camera (the report's `view`, or for test
// fixtures scripts/fixture-specs.ts). A lock file pins what was built: each template's spec hash and the view it got,
// so a test can rebuild every locked spec from its template and view and compare the hashes.

import { encodeSpec, SpecDecode, SpecRung, SpecTemplate, SpecV1, type EncodedSpec, type Spec } from "@parallax/core";
import { z } from "zod";

const name = z.string().regex(/^[a-z0-9-]+$/, "lowercase name");
/** A camera: the protocol target's video id (view-protocol.json), the key of its view in a calibration report. */
const camera = z.string().regex(/^[A-Za-z0-9_-]{11}$/, "a YouTube video id");

export const SpecTemplates = z
  .array(z.strictObject({ name, camera, spec: SpecTemplate }))
  .min(1)
  .refine((ts) => new Set(ts.map((t) => t.name)).size === ts.length, "template names must be distinct");
export type SpecTemplates = z.output<typeof SpecTemplates>;

export const SpecsLock = z.strictObject({
  /** Repository-relative directory holding the specs (<hash>.json) and their blobs (blobs/<sha256>.bin). */
  dir: z.string().min(1),
  specs: z.array(z.strictObject({ name, camera, spec: z.string().regex(/^[0-9a-f]{64}$/), view: SpecV1.shape.view })),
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

/** The lock of built specs stored in `dir`. */
export const lockOf = (dir: string, built: readonly BuiltSpec[]): SpecsLock => ({
  dir,
  specs: built.map((b) => ({ name: b.name, camera: b.camera, spec: b.encoded.hash, view: b.encoded.spec.view })),
});
/** A calibration report that cannot give the specs (build-specs.ts exits 65). */
export class BuildRefusal extends Error {
  override name = "BuildRefusal";
}

/** What building reads of a calibration report (view-calibration-report.ts CalibrationReport). */
export const ReportForBuild = z.object({
  status: z.enum(["provisional", "final"]),
  protocol: z.object({ sha256: z.string() }),
  read: z.strictObject({ rung: SpecRung, decode: SpecDecode }),
  cameras: z.array(z.object({ name: z.string(), video: z.string(), view: SpecV1.shape.view.nullable() })),
});
export type ReportForBuild = z.output<typeof ReportForBuild>;

/**
 * Each template's camera's view from a calibration report. Refused (BuildRefusal) unless the report is final, was
 * written under the protocol whose sha256 TRACKER-DECISIONS.md records last (`recorded`), read its windows exactly as
 * every template reads (rung and decode), and gives every template's camera a view (both its checks passed).
 */
export function viewsFromReport(
  report: ReportForBuild,
  recorded: readonly string[],
  templates: SpecTemplates,
): Map<string, Spec["view"]> {
  if (report.status !== "final") throw new BuildRefusal(`the report is ${report.status}, not final`);
  const last = recorded[recorded.length - 1];
  if (report.protocol.sha256 !== last)
    throw new BuildRefusal(`the report's protocol ${report.protocol.sha256} is not the last recorded one, ${last}`);
  const views = new Map<string, Spec["view"]>();
  for (const t of templates) {
    const read = { rung: t.spec.source.rung, decode: t.spec.decode };
    if (!Bun.deepEquals(read, report.read, true))
      throw new BuildRefusal(
        `template ${t.name} reads ${JSON.stringify(read)}; the report read ${JSON.stringify(report.read)}`,
      );
    const camera = report.cameras.find((c) => c.video === t.camera);
    if (!camera) throw new BuildRefusal(`template ${t.name}: the report has no camera ${t.camera}`);
    if (!camera.view) throw new BuildRefusal(`template ${t.name}: camera ${camera.name} did not pass both checks`);
    views.set(t.camera, camera.view);
  }
  return views;
}
