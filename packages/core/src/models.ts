// Model manifest (models/manifest.json): maps a detector's sha256, which is its identity in a spec, to a file in
// models/ and to where that file comes from. scripts/fetch-models.ts materializes it; the engine resolves specs by it.
// Node/Bun only (it reads files), so it is its own entry, @parallax/core/models, outside the package index: the
// index stays importable in a browser (the web app verifies readings with it).

import { join } from "node:path";
import { z } from "zod";
import { sha256Hex } from "./schema";

const source = z.discriminatedUnion("kind", [
  /** A published file, downloaded as-is. */
  z.strictObject({ kind: z.literal("url"), url: z.url() }),
  /**
   * Built from published weights by models/export/export.sh, whose pinned toolchain reproduces the file byte for
   * byte. `recipe` is the YOLOX experiment file (network size and input) under models/, and `weights` the checkpoint
   * it loads, verified before use.
   */
  z.strictObject({
    kind: z.literal("export"),
    recipe: z.string().regex(/^export\/[\w.-]+\.py$/, "a .py file in models/export/"),
    weights: z.strictObject({ url: z.url(), sha256: sha256Hex }),
  }),
]);

export const ModelManifest = z.record(
  sha256Hex,
  z.strictObject({
    file: z.string().regex(/^[\w.-]+\.onnx$/, "a plain .onnx file name"),
    description: z.string().min(1),
    license: z.enum(["Apache-2.0", "MIT"]),
    source,
  }),
);
export type ModelManifest = z.infer<typeof ModelManifest>;

export async function loadModelManifest(modelsDir: string): Promise<ModelManifest> {
  return ModelManifest.parse(await Bun.file(join(modelsDir, "manifest.json")).json());
}

/** The local path of the model a spec names. Throws if the manifest does not list it. */
export function modelPath(modelsDir: string, manifest: ModelManifest, sha256: string): string {
  const entry = manifest[sha256];
  if (!entry) throw new Error(`model ${sha256} is not in ${join(modelsDir, "manifest.json")}`);
  return join(modelsDir, entry.file);
}
