// Repository invariants for content-addressed data: specs/<hash>.json, specs/blobs/<sha256>, models/manifest.json.

import { expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { decodeSpec, loadModelManifest, toHex } from "../src";

const ROOT = join(import.meta.dir, "../../..");
const list = async (dir: string) =>
  (await readdir(dir, { withFileTypes: true })).filter((e) => e.isFile() && !e.name.startsWith(".")).map((e) => e.name);

test("every spec is canonical, schema-valid and stored under its hash", async () => {
  for (const name of await list(join(ROOT, "specs"))) {
    const { hash } = decodeSpec(await Bun.file(join(ROOT, "specs", name)).bytes());
    expect(name).toBe(`${hash}.json`);
  }
});

test("every spec blob is stored under its sha256", async () => {
  for (const name of await list(join(ROOT, "specs/blobs"))) {
    const bytes = await Bun.file(join(ROOT, "specs/blobs", name)).bytes();
    expect(name).toBe(toHex(new Bun.CryptoHasher("sha256").update(bytes).digest()));
  }
});

test("every spec's model and view blobs are available", async () => {
  const manifest = await loadModelManifest(join(ROOT, "models"));
  const blobs = new Set(await list(join(ROOT, "specs/blobs")));
  for (const name of await list(join(ROOT, "specs"))) {
    const { spec } = decodeSpec(await Bun.file(join(ROOT, "specs", name)).bytes());
    expect(manifest[spec.detector.sha256]).toBeDefined();
    if (spec.view.kind === "sobel_orientation_v1") {
      expect(blobs.has(spec.view.mask)).toBe(true);
      expect(blobs.has(spec.view.reference)).toBe(true);
    }
  }
});
