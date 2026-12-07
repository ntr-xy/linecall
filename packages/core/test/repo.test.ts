// Repository invariants for content-addressed data: specs/<hash>.json, specs/blobs/<sha256>, models/manifest.json.

import { expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { decodeSpec, parseCanonical, sha256, SPEC_TAG, SpecV1, SUPERSEDED_SPECS, SupersededSpec, toHex } from "../src";
import { loadModelManifest } from "../src/models";

const ROOT = join(import.meta.dir, "../../..");
const list = async (dir: string) =>
  (await readdir(dir, { withFileTypes: true })).filter((e) => e.isFile() && !e.name.startsWith(".")).map((e) => e.name);

/** The specs this schema reads: every file in specs/ but the superseded ones. */
const current = async () =>
  (await list(join(ROOT, "specs"))).filter((name) => !(name.replace(/\.json$/, "") in SUPERSEDED_SPECS));

test("every spec is canonical, schema-valid and stored under its hash", async () => {
  for (const name of await current()) {
    const { hash } = decodeSpec(await Bun.file(join(ROOT, "specs", name)).bytes());
    expect(name).toBe(`${hash}.json`);
  }
});

test("every superseded spec is in specs/ under its hash, unreadable by this schema, and refused by name", async () => {
  for (const hash of Object.keys(SUPERSEDED_SPECS)) {
    const bytes = await Bun.file(join(ROOT, "specs", `${hash}.json`)).bytes();
    expect(toHex(sha256(SPEC_TAG, bytes))).toBe(hash);
    expect(() => SpecV1.parse(parseCanonical(bytes))).toThrow();
    expect(() => decodeSpec(bytes)).toThrow(SupersededSpec);
  }
});

test("every spec blob is stored as <sha256>.bin", async () => {
  for (const name of await list(join(ROOT, "specs/blobs"))) {
    const bytes = await Bun.file(join(ROOT, "specs/blobs", name)).bytes();
    expect(name).toBe(`${toHex(new Bun.CryptoHasher("sha256").update(bytes).digest())}.bin`);
  }
});

test("every spec's model and view blobs are available", async () => {
  const manifest = await loadModelManifest(join(ROOT, "models"));
  const blobs = new Set(await list(join(ROOT, "specs/blobs")));
  for (const name of await current()) {
    const { spec } = decodeSpec(await Bun.file(join(ROOT, "specs", name)).bytes());
    expect(manifest[spec.detector.sha256]).toBeDefined();
    for (const sha of [spec.view.identity.mask, spec.view.identity.reference, spec.view.aim.reference])
      expect(blobs.has(`${sha}.bin`)).toBe(true);
  }
});
