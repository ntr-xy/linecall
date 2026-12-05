// The view calibration report (TRACKER-DECISIONS.md, "view calibration protocol", amended "identity and aim, after
// the split", "the protocol as committed data" and "loose files pinned by content"): its JSON shape and its Markdown
// rendering. The report embeds the protocol file's and the manifest's bytes and their sha256, every sha256 of the
// protocol file the decisions log records, and each check's policy (F2, F5), so what was declared and required is
// part of what was reported. Rendering only: every figure in it is computed by the rules of view-calibration.ts.

import type { AimFit, AimResult, AimTolerance } from "./edge-alignment";
import type { IdentityAndAimView } from "./view";
import type { Verdict } from "./view-calibration";
import { fitText, type AimEvaluation, type AimVerdict, type Appearance, type Overlay } from "./view-calibration";
import type { CheckPolicy, Protocol } from "./view-calibration-protocol";

/** A file as read (the manifest, the protocol file): its text (UTF-8) and the sha256 of its bytes. */
export type FileRecord = { sha256: string; text: string };

export const fileRecord = (bytes: Uint8Array): FileRecord => ({
  sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex"),
  text: new TextDecoder("utf-8", { fatal: true }).decode(bytes),
});

export type PositiveReport = {
  window: string;
  path: string;
  real: string;
  span: { start: string; end: string; local: string };
  segments: number;
  sampled: number[];
  /** The span's midpoint, the sun's elevation there (degrees) and the appearance group. */
  midpoint: string;
  sun: number;
  appearance: Appearance;
  nearBoundary: boolean;
  identity: { looScore: number; looFrames: number[]; looMaskCells: number; inSampleScore: number };
  aim: { noSibling: boolean; appearances: Appearance[]; result: AimResult; matches: boolean };
};

export type IdentityNegative = {
  name: string;
  required: boolean;
  kind: "camera" | "transform" | "synthetic";
  note: string;
  score: number;
  frames: number[];
};

export type AimNegative = {
  name: string;
  required: boolean;
  kind: "camera" | "transform" | "synthetic";
  note: string;
  evaluations: AimEvaluation[];
};

export type CameraReport = {
  name: string;
  video: string;
  location: { lat: number; lon: number };
  overlays: Overlay[];
  overlayCells: number;
  positives: PositiveReport[];
  identity: {
    final: { maskCells: number; edgedCells: number; stabilityCutoff: number | null; mask: string };
    negatives: IdentityNegative[];
    verdict: Verdict & { nFrom: string[] };
  };
  aim: {
    appearances: Appearance[];
    mapEdges: number[];
    mapRegionEdges: number[][];
    referenceRefusal: string | null;
    negatives: AimNegative[];
    verdict: AimVerdict;
  };
};

export type CalibrationReport = {
  status: "provisional" | "final";
  protocol: FileRecord;
  /** Every sha256 of the protocol file TRACKER-DECISIONS.md records, in order: the last binds. */
  recorded: readonly string[];
  manifest: FileRecord;
  /** How every window was read (the protocol's), and the ffmpeg version that read them. */
  read: Protocol["read"];
  ffmpeg: string;
  policies: { identity: CheckPolicy; aim: CheckPolicy };
  tolerance: AimTolerance;
  /** Each camera, with the spec-shaped view (blob sha256s, threshold, tolerance) if both its checks pass. */
  cameras: (CameraReport & { view: IdentityAndAimView | null })[];
};

/**
 * How near a measured fit comes to the tolerance: the largest of |component| / its tolerance (≤ 1 is within it), or
 * null when unmeasured. Reporting only (an unmeasured window is never near).
 */
export function toleranceRatio(fit: AimFit | null, t: AimTolerance): number | null {
  if (!fit) return null;
  const r = (v: number, max: number) => (max === 0 ? (v === 0 ? 0 : Infinity) : Math.abs(v) / max);
  return Math.max(
    r(fit.tx, t.maxShift),
    r(fit.ty, t.maxShift),
    r(fit.scalePermille, t.maxScale),
    r(fit.rollPermille, t.maxRoll),
  );
}

/** The required aim negative evaluation nearest to matching: the measured one of least toleranceRatio, or null. */
export function nearestAimNegative(
  negatives: readonly AimNegative[],
  t: AimTolerance,
): { name: string; against: string; fit: AimFit; ratio: number } | null {
  let best: { name: string; against: string; fit: AimFit; ratio: number } | null = null;
  for (const n of negatives)
    if (n.required)
      for (const e of n.evaluations) {
        const ratio = toleranceRatio(e.result.fit, t);
        if (ratio !== null && (best === null || ratio < best.ratio))
          best = { name: n.name, against: e.against, fit: e.result.fit!, ratio };
      }
  return best;
}

const evalText = (e: AimEvaluation) =>
  `${e.against}: ${fitText(e.result.fit)} ${e.result.measuredFrames}/${e.result.validRegions.length}` +
  `${e.matches ? " **MATCH**" : ""}`;

/** The report as Markdown. */
export function reportMarkdown(r: CalibrationReport): string {
  const md: string[] = [];
  const line = (s = "") => md.push(s);
  const { rung, decode } = r.read;
  line(`# View calibration — ${r.status.toUpperCase()}`);
  line();
  line(`Rung ${rung.width}x${rung.height} ${rung.codec} ${rung.fps} fps; ffmpeg ${r.ffmpeg} (self-test passed).`);
  line(`Decode \`${JSON.stringify(decode)}\` (the protocol's).`);
  line(
    `Protocol sha256 \`${r.protocol.sha256}\`, manifest sha256 \`${r.manifest.sha256}\` (both embedded in the JSON report).`,
  );
  line(
    `Protocol sha256 recorded in TRACKER-DECISIONS.md, in order (the last binds): ` +
      `${r.recorded.map((h) => `\`${h}\``).join(", ")}.`,
  );
  line();
  line("## Policies");
  line();
  for (const p of [r.policies.identity, r.policies.aim]) {
    line(`- **${p.check}** (\`${p.kind}\`): ${p.rule}`);
    line(`  - required: ${p.required.join("; ")}`);
    line(`  - reported: ${p.reported.join("; ")}`);
  }
  line();
  line("## Summary");
  line();
  line(
    "| camera | identity P / N / margin | identity verdict | aim availability | aim verdict | nearest required aim negative |",
  );
  line("|---|---|---|---|---|---|");
  for (const c of r.cameras) {
    const v = c.identity.verdict;
    const a = c.aim.verdict.availability;
    const near = nearestAimNegative(c.aim.negatives, r.tolerance);
    line(
      `| ${c.name} \`${c.video}\` | ${v.p} / ${v.n} / ${v.margin} | ` +
        `${v.verdict === "pass" ? `pass, threshold ${v.threshold}` : `**insufficient** (${v.why})`} | ` +
        `windows ${a.windows}/${a.of}, frames ${a.frames}/${a.ofFrames} | ` +
        `${c.aim.verdict.verdict === "pass" ? "pass" : `**fail** (${c.aim.verdict.failures.length})`} | ` +
        `${near ? `${near.name} vs ${near.against}: ${fitText(near.fit)}, ratio ${near.ratio.toFixed(2)}` : "none measured"} |`,
    );
  }
  line();
  for (const c of r.cameras) cameraMarkdown(c, r.tolerance, line);
  return md.join("\n");
}

function cameraMarkdown(c: CameraReport, t: AimTolerance, line: (s?: string) => void): void {
  line(`## ${c.name} \`${c.video}\``);
  line();
  line(
    `Location ${c.location.lat}, ${c.location.lon}. Overlays (grid pixels x, y, w, h), ${c.overlayCells} overlay cells:`,
  );
  for (const o of c.overlays) line(`- (${o.x}, ${o.y}, ${o.w}, ${o.h}) ${o.what}`);
  line();
  line("### Positives");
  line();
  line(
    "| window | local | segments | sampled sq | sun (midpoint) | group | identity LOO | LOO frames | LOO mask | in-sample | aim LOO (maps) | aim frames | aim |",
  );
  line("|---|---|---|---|---|---|---|---|---|---|---|---|---|");
  for (const p of c.positives)
    line(
      `| ${p.window} | ${p.span.local} | ${p.segments} | ${p.sampled.join(", ")} | ` +
        `${p.sun.toFixed(2)}° ${p.midpoint}${p.nearBoundary ? " **near a boundary**" : ""} | ${p.appearance} | ` +
        `**${p.identity.looScore}** | ${p.identity.looFrames.join(", ")} | ${p.identity.looMaskCells} | ` +
        `${p.identity.inSampleScore} | ${fitText(p.aim.result.fit)} (${p.aim.appearances.join(", ")}` +
        `${p.aim.noSibling ? "; **no sibling**" : ""}; chose ${p.aim.result.reference}) | ` +
        `${p.aim.result.measuredFrames}/${p.aim.result.validRegions.length}, valid ${p.aim.result.validRegions.join(" ")}, ` +
        `by map ${p.aim.result.measuredByMap.join("/")} | ${p.aim.matches ? "within" : "**FAIL**"} |`,
    );
  if (c.positives.length === 2) {
    line();
    line("Only two positive windows: each leave-one-out reference rests on one other window (weak).");
  }
  line();
  line("### Identity (`sobel_orientation_v1`)");
  line();
  const f = c.identity.final;
  line(`Final mask: ${f.maskCells} cells (of ${f.edgedCells} with edges; stability cutoff ${f.stabilityCutoff}):`);
  line();
  line("```");
  line(f.mask);
  line("```");
  line();
  for (const [title, rows] of [
    ["Required negatives", c.identity.negatives.filter((s) => s.required)],
    ["Reported only", c.identity.negatives.filter((s) => !s.required)],
  ] as const) {
    line(`#### ${title}`);
    line();
    line("| negative | kind | score | frames | note |");
    line("|---|---|---|---|---|");
    for (const s of rows) line(`| ${s.name} | ${s.kind} | **${s.score}** | ${s.frames.join(", ")} | ${s.note} |`);
    line();
  }
  const v = c.identity.verdict;
  line(
    `P = ${v.p}, N = ${v.n} (${v.nFrom.join("; ")}), margin ${v.margin}: ` +
      (v.verdict === "pass" ? `**PASS**, threshold ${v.threshold}.` : `**INSUFFICIENT** (${v.why}).`),
  );
  line();
  line("### Aim (`edge_alignment_v1`)");
  line();
  line(
    `Tolerance maxShift ${t.maxShift}, maxScale ${t.maxScale}, maxRoll ${t.maxRoll}. Final reference: ` +
      c.aim.appearances
        .map((a, k) => `map ${k} ${a} ${c.aim.mapEdges[k]} edges (regions ${c.aim.mapRegionEdges[k]!.join(" ")})`)
        .join("; ") +
      (c.aim.referenceRefusal ? `; **refused: ${c.aim.referenceRefusal}**` : "") +
      ".",
  );
  line();
  for (const [title, rows] of [
    ["Required negatives", c.aim.negatives.filter((s) => s.required)],
    ["Reported only", c.aim.negatives.filter((s) => !s.required)],
  ] as const) {
    line(`#### ${title}`);
    line();
    line("| negative | kind | evaluations: fit (tx, ty, scale, roll), measured frames | note |");
    line("|---|---|---|---|");
    for (const s of rows) line(`| ${s.name} | ${s.kind} | ${s.evaluations.map(evalText).join("; ")} | ${s.note} |`);
    line();
  }
  const a = c.aim.verdict;
  line(
    `Availability: ${a.availability.windows}/${a.availability.of} positive windows measured, ` +
      `${a.availability.frames}/${a.availability.ofFrames} frames. ` +
      (a.verdict === "pass" ? "**PASS**." : `**FAIL**:`),
  );
  for (const why of a.failures) line(`- ${why}`);
  line();
}
