// The golden fixtures' segments (test/golden.json pins each by sha256).
//
//   bun packages/engine/scripts/fixtures.ts materialize --store <dir or https base>
//   bun packages/engine/scripts/fixtures.ts materialize --from <dir> [--from <dir>...]
//   bun packages/engine/scripts/fixtures.ts pack --out <dir>
//
// materialize fills test/.segments/<window>/ (a capture directory: index.json + <sq>.ts). With --store it fetches
// <base>/<sha256> for every pinned segment (a content-addressed store: a local directory or an https URL prefix);
// with --from it searches the directories recursively for files named <sq>.ts (e.g. the spike S1 captures). Every
// file is used only if its sha256 matches. pack writes the store from materialized windows: <out>/<sha256>.

import { decodeSpec } from "@parallax/core";
import { mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { writeCapture } from "../src/directory-source";
import { validateSegment } from "../src/segment";
import { loadGolden, sha256, specFile, verifiedWindowDir, windowDir } from "../test/fixtures";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    from: { type: "string", multiple: true },
    store: { type: "string" },
    out: { type: "string" },
  },
});
const usage = () => {
  console.error(
    "usage: fixtures.ts materialize --store <dir|https base> | materialize --from <dir>... | pack --out <dir>",
  );
  process.exit(64);
};

const golden = await loadGolden();
const { spec } = decodeSpec(await Bun.file(specFile(golden.primary)).bytes());

if (positionals[0] === "pack") {
  if (!values.out) usage();
  await mkdir(values.out!, { recursive: true });
  let n = 0;
  for (const w of golden.windows) {
    const dir = await verifiedWindowDir(w);
    for (const s of w.segments) {
      await Bun.write(join(values.out!, s.sha256), Bun.file(join(dir, `${s.sq}.ts`)));
      n++;
    }
  }
  console.log(`packed ${n} segments into ${values.out}`);
  process.exit(0);
}
if (positionals[0] !== "materialize" || (!values.store && !values.from?.length)) usage();

/** The bytes of one pinned segment, or null if the source does not have them. */
let lookup: (sq: number, sha: string) => Promise<Uint8Array | null>;
if (values.store) {
  const base = values.store.replace(/\/$/, "");
  lookup = async (_sq, sha) => {
    if (/^https:\/\//.test(base)) {
      const res = await fetch(`${base}/${sha}`);
      return res.ok ? new Uint8Array(await res.arrayBuffer()) : null;
    }
    const f = Bun.file(join(base, sha));
    return (await f.exists()) ? f.bytes() : null;
  };
} else {
  const candidates = new Map<number, string[]>();
  for (const root of values.from!)
    for (const rel of await readdir(root, { recursive: true })) {
      const m = rel.match(/(?:^|\/)(\d+)\.ts$/);
      if (m) candidates.set(Number(m[1]), [...(candidates.get(Number(m[1])) ?? []), join(root, rel)]);
    }
  lookup = async (sq, sha) => {
    for (const path of candidates.get(sq) ?? []) {
      const b = await Bun.file(path).bytes();
      if (sha256(b) === sha) return b;
    }
    return null;
  };
}

let failed = false;
for (const w of golden.windows) {
  const segments = [];
  for (const s of w.segments) {
    const bytes = await lookup(s.sq, s.sha256);
    if (!bytes || sha256(bytes) !== s.sha256) {
      console.error(`${w.name}: no bytes with sha256 ${s.sha256} for sq ${s.sq}`);
      failed = true;
      break;
    }
    segments.push({ ...s, bytes, payloadHash: validateSegment(bytes, s, spec.source.rung) });
  }
  if (segments.length !== w.segments.length) continue;
  await writeCapture(windowDir(w), w.source, segments);
  console.log(`ok ${w.name}: ${segments.length} segments -> ${windowDir(w)}`);
}
process.exit(failed ? 1 : 0);
