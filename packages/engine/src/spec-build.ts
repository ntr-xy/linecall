// Specs built, never hand-edited: a spec template (calibration/spec-templates.json: everything but the view, fixed
// before calibration) plus the view calibration produced for the template's camera (the report's `view`, or for test
// fixtures scripts/fixture-specs.ts). A lock file pins what was built: each template's spec hash and the view it got,
// so a test can rebuild every locked spec from its template and view and compare the hashes.

import { encodeSpec, SpecTemplate, SpecV1, type EncodedSpec, type Spec } from "@parallax/core";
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
