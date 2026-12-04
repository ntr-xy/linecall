// Cross-session evidence check on captured windows (spike S1 layout: <window>/<session>/{report.json,<sq>.ts}).
// Every session of a window must give the same evidence root from our demuxer: A and B (same rendition, different
// network paths and CDN nodes) and C (the muxed audio+video rendition of the same 720p rung).
//
//   bun packages/core/scripts/verify-s1.ts <window-dir>...
// Exits non-zero if any window's sessions disagree or any segment fails to demux.

import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { toHex } from "../src/bytes";
import { evidenceRoot, payloadHash } from "../src/evidence";

type Report = { label: string; segments: { sq: number; videoHash: string }[] };

let failed = false;
for (const dir of process.argv.slice(2)) {
  const sessions = (await readdir(dir)).sort();
  const roots = new Map<string, string>();
  let ffmpegAgree = 0;
  let total = 0;
  for (const s of sessions) {
    const report: Report = await Bun.file(join(dir, s, "report.json")).json();
    const segs = [];
    for (const { sq, videoHash } of report.segments) {
      const h = payloadHash(await Bun.file(join(dir, s, `${sq}.ts`)).bytes());
      segs.push({ sq, payloadHash: h });
      total++;
      if (toHex(h) === videoHash) ffmpegAgree++;
    }
    roots.set(s, toHex(evidenceRoot(segs)));
  }
  const distinct = new Set(roots.values());
  const ok = distinct.size === 1;
  failed ||= !ok;
  console.log(`${ok ? "MATCH " : "DIFFER"} ${dir}`);
  for (const [s, r] of roots) console.log(`  ${s.padEnd(14)} ${r}`);
  console.log(`  per-segment hash equals ffmpeg Annex-B output (spike S1) on ${ffmpegAgree}/${total} segments`);
}
process.exit(failed ? 1 : 0);
