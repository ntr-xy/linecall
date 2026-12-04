// Calibrate the view check's two kinds, identity (sobel_orientation_v1) and aim (edge_alignment_v1), for every target
// camera of one manifest, under the protocol declared before any score (TRACKER-DECISIONS.md, "view calibration
// protocol" and its amendment "identity and aim, after the split"): leave-one-window-out results of the positives, the
// declared negatives of each check's policy, each check's verdict, the identity mask and the aim reference's maps.
//
//   bun packages/engine/scripts/calibrate-view.ts --manifest <file.json> --out <prefix> [--write-blobs <dir>]
//
// The manifest (view-calibration.ts `Manifest`; paths absolute, or relative to the manifest's directory):
//   { "status": "provisional" | "final", "spec": "<spec file: its decode recipe and rung>",
//     "cameras": [{ "name", "video", "zone", "utcOffsetMinutes", "location": { "lat", "lon" },
//                   "overlays": [{ "x", "y", "w", "h", "what" }], "positives": ["<capture dir>", ...] }, ...],
//     "otherCameras": [{ "path": "<capture dir or loose .ts>", "note": "...", "sameCameraAs"?: "<target video>" }] }
// It must name the declared target cameras and every declared other-camera negative (checkDeclared). Every input is
// refused if it names a held-out capture, by its path and by its resolved path, before it is read
// (view-calibration-input.ts). The transforms and synthetic pictures are the protocol's, not the manifest's. Writes
// <prefix>.json (embedding the manifest and its sha256, and both policies) and <prefix>.md. --write-blobs is refused
// unless the manifest's status is "final", and writes blobs only for a camera whose two checks both pass.
// Deterministic: the same inputs give the same bytes.

import { decodeSpec } from "@parallax/core";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  edgeAlignmentV1 as aimKind,
  EngineRefusal,
  FfmpegDecoder,
  sobelOrientationV1 as v1,
  storeBlob,
} from "../src/index";
import {
  aimMask,
  aimReference,
  aimRule,
  AIM_POLICY,
  AIM_TOLERANCE,
  appearanceOf,
  calibrate,
  checkDeclared,
  evaluateAim,
  IDENTITY_POLICY,
  leaveOneOut,
  Manifest,
  maskCells,
  maskPicture,
  midpoint,
  nearBoundary,
  OTHER_CAMERAS,
  overlayCells,
  refuseHeldOut,
  sunElevation,
  SYNTHETICS,
  thresholdRule,
  TRANSFORMS,
  windowScore,
  type AimWindow,
} from "../src/view-calibration";
import { readInput, readWindow, type CalibrationWindow } from "../src/view-calibration-input";
import {
  manifestRecord,
  reportMarkdown,
  type AimNegative,
  type CalibrationReport,
  type CameraReport,
  type IdentityNegative,
  type PositiveReport,
} from "../src/view-calibration-report";

const ROOT = join(import.meta.dir, "../../..");
const SELF_TEST = join(ROOT, "vectors/mpegts/boston-4849211-itag95-whole.mpegts");

const { values } = parseArgs({
  options: {
    manifest: { type: "string" },
    out: { type: "string" },
    "write-blobs": { type: "string" },
  },
});
if (!values.manifest || !values.out) {
  console.error("usage: calibrate-view.ts --manifest <file.json> --out <prefix> [--write-blobs <dir>]");
  process.exit(64);
}
for (const ext of [".json", ".md"])
  if (resolve(values.out + ext) === resolve(values.manifest)) {
    console.error(`--out ${values.out} would overwrite the manifest`);
    process.exit(64);
  }
const manifestBytes = await readInput(values.manifest);
const manifest = Manifest.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(manifestBytes)));
checkDeclared(manifest);
if (values["write-blobs"] && manifest.status !== "final") {
  console.error(`--write-blobs needs a final manifest; this one is ${manifest.status}`);
  process.exit(64);
}
const manifestDir = dirname(resolve(values.manifest));
const at = (p: string) => (isAbsolute(p) ? p : join(manifestDir, p));
const cameras = manifest.cameras.map((c) => ({ ...c, positives: c.positives.map(at) }));
const others = manifest.otherCameras.map((o) => ({ ...o, path: at(o.path) }));
// By name, before any input is touched.
for (const p of [at(manifest.spec), ...cameras.flatMap((c) => c.positives), ...others.map((o) => o.path)])
  refuseHeldOut(p);

const { spec } = decodeSpec(await readInput(at(manifest.spec)));
const rung = spec.source.rung;
const { width: W, height: H } = rung;
const decoder = await FfmpegDecoder.create(spec.decode);
await decoder.selfTest(await Bun.file(SELF_TEST).bytes());

const iso = (ms: number) => new Date(ms).toISOString();
const local = (ms: number, c: (typeof cameras)[number]) => {
  const t = new Date(ms + c.utcOffsetMinutes * 60_000).toISOString();
  return `${t.slice(0, 10)} ${t.slice(11, 16)} ${c.zone}`;
};
const where = (w: CalibrationWindow) =>
  [w.span ? `sampled sq ${w.sampled.join(", ")}` : "", w.partial ?? ""].filter(Boolean).join("; ");

// ---------------------------------------------------------------------------------------------------------------
// Every window, read once

const positives = new Map<string, CalibrationWindow[]>();
for (const c of cameras) {
  const read: CalibrationWindow[] = [];
  for (const dir of c.positives) {
    const w = await readWindow(dir, true, rung, decoder);
    if (w.video !== c.video) throw new Error(`positive ${dir} is a capture of ${w.video}, not ${c.video}`);
    if (!w.span) throw new Error(`positive ${dir} is not a capture window`);
    const same = read.find((p) => p.span!.startMs < w.span!.endMs && w.span!.startMs < p.span!.endMs);
    if (same) throw new Error(`positives ${same.path} and ${dir} overlap: one window counts once`);
    read.push(w);
    console.error(`${c.name} positive ${w.label}: sampled sq ${w.sampled.join(", ")}`);
  }
  positives.set(c.video, read);
}
const otherWindows: { window: CalibrationWindow; note: string; sameCameraAs: string | undefined }[] = [];
for (const o of others) {
  const window = await readWindow(o.path, false, rung, decoder);
  otherWindows.push({ window, note: o.note, sameCameraAs: o.sameCameraAs });
  console.error(`other camera ${window.label}`);
}

// ---------------------------------------------------------------------------------------------------------------
// Each camera, both checks

const featuresOf = (pictures: readonly Uint8Array[]) => pictures.map((p) => v1.features(p, W, H));
const usedBy = (name: string) => ({
  identity: IDENTITY_POLICY.required.includes(name) ? true : IDENTITY_POLICY.reported.includes(name) ? false : null,
  aim: AIM_POLICY.required.includes(name) ? true : AIM_POLICY.reported.includes(name) ? false : null,
});

const reports: CameraReport[] = [];
const finals = new Map<string, { identity: ReturnType<typeof calibrate>; aim: Uint8Array[] }>();
for (const c of cameras) {
  const pos = positives.get(c.video)!;
  const excluded = overlayCells(c.overlays);
  const mask = aimMask(c.overlays);

  // Identity: leave one window out across all positives, and the final reference and mask.
  const posFeatures = pos.map((w) => featuresOf(w.pictures));
  const loo = leaveOneOut(posFeatures, excluded);
  const identityFinal = calibrate(posFeatures, excluded);
  const identityScore = (pictures: readonly Uint8Array[]) =>
    windowScore(featuresOf(pictures), identityFinal.reference, identityFinal.mask);

  // Aim: appearance groups by the sun at each window's midpoint, leave one window out, the final reference.
  const suns = pos.map((w) => sunElevation(c.location.lat, c.location.lon, midpoint(w.span!)));
  const aimWindows: AimWindow[] = pos.map((w, i) => ({
    appearance: appearanceOf(suns[i]!),
    maps: w.pictures.map((p) => aimKind.edgeMap(p, W, H)),
  }));
  const aimFinal = aimReference(aimWindows, mask);
  let referenceRefusal: string | null = null;
  try {
    aimKind.checkAim(aimFinal.reference, AIM_TOLERANCE);
  } catch (e) {
    if (!(e instanceof EngineRefusal)) throw e;
    referenceRefusal = e.message;
  }

  const positiveReports: PositiveReport[] = pos.map((w, i) => {
    const ref = aimReference(aimWindows, mask, i);
    const result = aimKind.aim(w.pictures, W, H, ref.reference);
    console.error(`${c.name} aim LOO ${w.label}: ${result.fit ? JSON.stringify(result.fit) : "unmeasured"}`);
    return {
      window: w.label,
      path: w.path,
      real: w.real,
      span: { start: iso(w.span!.startMs), end: iso(w.span!.endMs), local: local(w.span!.startMs, c) },
      segments: w.sqs.length,
      sampled: w.sampled,
      midpoint: iso(midpoint(w.span!)),
      sun: suns[i]!,
      appearance: aimWindows[i]!.appearance,
      nearBoundary: nearBoundary(suns[i]!),
      identity: {
        looScore: loo[i]!.score,
        looFrames: loo[i]!.frames,
        looMaskCells: loo[i]!.maskCells,
        inSampleScore: identityScore(w.pictures).score,
      },
      aim: {
        noSibling: ref.noSibling,
        appearances: ref.appearances,
        result,
        matches: aimKind.aimMatches(result, AIM_TOLERANCE),
      },
    };
  });

  // Negatives: each scored by the checks whose policy names it, required or reported as the policy says.
  const identityNegatives: IdentityNegative[] = [];
  const aimNegatives: AimNegative[] = [];
  const negative = (
    name: string,
    kind: "camera" | "transform" | "synthetic",
    pictures: readonly Uint8Array[],
    note: string,
    use: { identity: boolean | null; aim: boolean | null },
  ) => {
    if (use.identity !== null)
      identityNegatives.push({ name, required: use.identity, kind, note, ...identityScore(pictures) });
    if (use.aim !== null)
      aimNegatives.push({
        name,
        required: use.aim,
        kind,
        note,
        evaluations: evaluateAim(
          { pictures, width: W, height: H },
          aimFinal.reference,
          aimFinal.appearances,
          AIM_TOLERANCE,
        ),
      });
    console.error(`${c.name} negative ${name}`);
  };

  const cameraUse = usedBy(OTHER_CAMERAS);
  const reportedOnly = {
    identity: cameraUse.identity === null ? null : false,
    aim: cameraUse.aim === null ? null : false,
  };
  for (const o of otherWindows) {
    const same = o.sameCameraAs === c.video;
    if (!same && o.window.video === c.video)
      throw new Error(`required negative ${o.window.path} is a capture of the camera itself (${c.video})`);
    const note = [o.note, same ? "the same camera under another id: reported" : "", where(o.window)];
    negative(
      o.window.label,
      "camera",
      o.window.pictures,
      note.filter(Boolean).join("; "),
      same ? reportedOnly : cameraUse,
    );
  }
  for (const other of cameras.filter((x) => x.video !== c.video))
    for (const w of positives.get(other.video)!)
      negative(w.label, "camera", w.pictures, `${other.name} positive; ${where(w)}`, cameraUse);
  for (const t of TRANSFORMS) {
    const use = usedBy(t.name);
    if (use.identity === null && use.aim === null) continue;
    for (const w of pos)
      negative(
        `${t.name}: ${w.label}`,
        "transform",
        t.apply({ pictures: w.pictures, width: W, height: H, overlays: c.overlays }),
        "",
        use,
      );
  }
  for (const s of SYNTHETICS) negative(s.name, "synthetic", s.frames(W, H), "", usedBy(s.name));

  const requiredIdentity = identityNegatives.filter((n) => n.required);
  const identityVerdict = thresholdRule(
    loo.map((l) => l.score),
    requiredIdentity.map((n) => n.score),
    maskCells(identityFinal.mask),
  );
  const aimVerdict = aimRule(
    referenceRefusal,
    positiveReports.map((p) => ({ name: p.window, result: p.aim.result, matches: p.aim.matches })),
    aimNegatives.filter((n) => n.required),
  );
  reports.push({
    name: c.name,
    video: c.video,
    location: c.location,
    overlays: c.overlays,
    overlayCells: excluded.filter(Boolean).length,
    positives: positiveReports,
    identity: {
      final: {
        maskCells: maskCells(identityFinal.mask),
        edgedCells: identityFinal.edged,
        stabilityCutoff: identityFinal.cutoff,
        mask: maskPicture(identityFinal.mask),
      },
      negatives: identityNegatives,
      verdict: {
        ...identityVerdict,
        nFrom: requiredIdentity.filter((n) => n.score === identityVerdict.n).map((n) => n.name),
      },
    },
    aim: {
      appearances: aimFinal.appearances,
      mapEdges: aimFinal.reference.map((m) => m.filter((v) => v !== 0).length),
      mapRegionEdges: aimFinal.reference.map((m) => aimKind.regionEdges(m)),
      referenceRefusal,
      negatives: aimNegatives,
      verdict: aimVerdict,
    },
  });
  finals.set(c.video, { identity: identityFinal, aim: aimFinal.reference });
  console.error(`${c.name}: identity ${identityVerdict.verdict}, aim ${aimVerdict.verdict}`);
}

// ---------------------------------------------------------------------------------------------------------------
// Report

const report: CalibrationReport = {
  status: manifest.status,
  manifest: manifestRecord(manifestBytes),
  spec: { rung, ffmpeg: decoder.version },
  policies: { identity: IDENTITY_POLICY, aim: AIM_POLICY },
  tolerance: AIM_TOLERANCE,
  cameras: reports,
};
await Bun.write(`${values.out}.json`, JSON.stringify(report, null, 2) + "\n");
await Bun.write(`${values.out}.md`, reportMarkdown(report));
console.error(`wrote ${values.out}.json and ${values.out}.md`);

if (values["write-blobs"]) {
  const dir = values["write-blobs"];
  for (const c of reports) {
    const v = c.identity.verdict;
    if (v.verdict !== "pass" || c.aim.verdict.verdict !== "pass") {
      console.error(`no blobs for ${c.name}: identity ${v.verdict}, aim ${c.aim.verdict.verdict}`);
      continue;
    }
    const f = finals.get(c.video)!;
    v1.checkView(f.identity.mask, f.identity.reference, v.threshold);
    aimKind.checkAim(f.aim, AIM_TOLERANCE);
    const blobs = {
      camera: c.name,
      identity: {
        kind: "sobel_orientation_v1",
        mask: await storeBlob(dir, v1.encodeMask(f.identity.mask)),
        reference: await storeBlob(dir, v1.encodeReference(f.identity.reference)),
        threshold: v.threshold,
      },
      aim: {
        kind: "edge_alignment_v1",
        reference: await storeBlob(dir, aimKind.encodeAimReference(f.aim)),
        ...AIM_TOLERANCE,
      },
    };
    console.log(JSON.stringify(blobs));
  }
}
