// Materialize the golden fixtures (test/golden.json) into test/.segments/: every pinned segment is looked up by name
// (<sq>.ts) under the given directories, searched recursively, and copied only if its sha256 matches.
//
//   bun packages/engine/scripts/fixtures.ts materialize --from <dir> [--from <dir>...]
//
// Today the bytes come from the spike S1 capture directories; any copy with the right hashes will do.

import { decodeSpec } from "@parallax/core";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { writeCapture } from "../src/directory-source";
import { validateSegment } from "../src/segment";
import { loadGolden, sha256, specFile, windowDir } from "../test/fixtures";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { from: { type: "string", multiple: true } },
});
if (positionals[0] !== "materialize" || !values.from?.length) {
  console.error("usage: bun packages/engine/scripts/fixtures.ts materialize --from <dir> [--from <dir>...]");
  process.exit(64);
}

/** sq -> candidate files named <sq>.ts under the given roots. */
const candidates = new Map<number, string[]>();
for (const root of values.from)
  for (const rel of await readdir(root, { recursive: true })) {
    const m = rel.match(/(?:^|\/)(\d+)\.ts$/);
    if (m) candidates.set(Number(m[1]), [...(candidates.get(Number(m[1])) ?? []), join(root, rel)]);
  }

const golden = await loadGolden();
const { spec } = decodeSpec(await Bun.file(specFile(golden)).bytes());
let failed = false;
for (const w of golden.windows) {
  const segments = [];
  for (const s of w.segments) {
    let bytes: Uint8Array | null = null;
    for (const path of candidates.get(s.sq) ?? []) {
      const b = await Bun.file(path).bytes();
      if (sha256(b) === s.sha256) {
        bytes = b;
        break;
      }
    }
    if (!bytes) {
      console.error(`${w.name}: no file ${s.sq}.ts with sha256 ${s.sha256} under ${values.from.join(", ")}`);
      failed = true;
      break;
    }
    segments.push({ ...s, bytes, payloadHash: validateSegment(bytes, s, spec.source.rung) });
  }
  if (segments.length !== w.segments.length) continue;
  await writeCapture(windowDir(w), w.video, segments);
  console.log(`ok ${w.name}: ${segments.length} segments -> ${windowDir(w)}`);
}
process.exit(failed ? 1 : 0);
