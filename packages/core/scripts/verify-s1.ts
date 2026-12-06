// Cross-session evidence check on captured windows (spike S1 layout: <window>/<session>/{report.json,<sq>.ts}).
// Every session of a window must give the same evidence root from our demuxer: A and B (same rendition, different
// network paths and CDN nodes) and C (the muxed audio+video rendition of the same 720p rung). Every segment must also
// hold exactly fps x EXTINF access units (30 fps feeds).
//
// Historical: spike S1's check, kept as it ran on S1's captures, whose segments are all a whole number of ms (5.0 s).
// It times a segment as EXTINF x 1000 ms and refuses any other; the engine's time rule for EXTINFs such as 5.066666
// (152 frames) is packages/engine/src/hls.ts, and for capture reports packages/engine/src/capture-report.ts.
//
//   bun packages/core/scripts/verify-s1.ts <window-dir>...
// Exits non-zero if any window's sessions disagree or any segment fails to demux.

import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { toHex } from "../src/bytes";
import { evidenceRoot, segmentEvidence } from "../src/evidence";

type Report = { label: string; segments: { sq: number; pdt: string; durationS: number; videoHash: string }[] };
const FPS = 30;

let failed = false;
for (const dir of process.argv.slice(2)) {
  const sessions = (await readdir(dir)).sort();
  const roots = new Map<string, string>();
  let ffmpegAgree = 0;
  let total = 0;
  for (const s of sessions) {
    const report: Report = await Bun.file(join(dir, s, "report.json")).json();
    const segs = [];
    for (const { sq, pdt, durationS, videoHash } of report.segments) {
      if (!Number.isInteger(durationS * 1000))
        throw new Error(
          `${s} sq ${sq}: EXTINF ${durationS} s is not a whole number of ms, which this S1 check predates`,
        );
      const { payloadHash: h, accessUnits } = segmentEvidence(await Bun.file(join(dir, s, `${sq}.ts`)).bytes());
      if (accessUnits !== FPS * durationS) {
        failed = true;
        console.log(`  ${s} sq ${sq}: ${accessUnits} access units, expected ${FPS * durationS}`);
      }
      segs.push({ sq, pdtMs: Date.parse(pdt), durMs: durationS * 1000, payloadHash: h });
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
