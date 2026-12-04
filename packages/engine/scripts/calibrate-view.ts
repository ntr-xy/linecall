// Calibrate the view check's two kinds, identity (sobel_orientation_v1) and aim (edge_alignment_v1), for every target
// camera of the protocol, under the protocol declared before any score (TRACKER-DECISIONS.md, "view calibration
// protocol" and its amendments "identity and aim, after the split" and "the protocol as committed data"). I/O only:
// the protocol's rules are view-calibration-protocol.ts, the calibration view-calibration-camera.ts.
//
//   bun packages/engine/scripts/calibrate-view.ts --manifest <file.json> --out <prefix> [--write-blobs <dir>]
//
// What is calibrated (the spec, the target cameras, their locations, overlays and positive windows, the other-camera
// negatives, each check's required and reported negatives) is the committed protocol file,
// packages/engine/calibration/view-protocol.json, whose sha256 TRACKER-DECISIONS.md records. The manifest (paths
// absolute, or relative to the manifest's directory) only binds that protocol and says where its windows are here:
//   { "protocol": "<the protocol file's sha256>", "status": "provisional" | "final", "spec": "<spec file>",
//     "windows": { "<video> <window start> <capture label>" | "<video>.ts": "<capture dir or loose .ts>", ... } }
// Refused unless the protocol file's sha256, the recorded one and the manifest's agree; if the manifest maps an
// undeclared window or leaves out a declared negative or an `always` positive (a final manifest: any positive); if
// the spec is not the declared one; if a window is not what its declaration says. Every input is refused if it names
// a held-out capture, by its path and by its resolved path, or if it is a file with more than one hard link, before
// it is read (view-calibration-input.ts). Writes <prefix>.json (embedding the protocol file and the manifest with
// their sha256, and both policies) and <prefix>.md. --write-blobs is refused unless the manifest's status is "final",
// and writes blobs only for a camera whose two checks both pass. Deterministic: the same inputs give the same bytes.

import { decodeSpec } from "@parallax/core";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { edgeAlignmentV1 as aimKind, FfmpegDecoder, sobelOrientationV1 as v1, storeBlob } from "../src/index";
import { AIM_TOLERANCE, refuseHeldOut } from "../src/view-calibration";
import { calibrateCameras } from "../src/view-calibration-camera";
import { readInput, readWindow } from "../src/view-calibration-input";
import {
  bindProtocol,
  checkPolicies,
  DECISIONS_FILE,
  Manifest,
  ManifestRefusal,
  parseProtocol,
  planOf,
  PROTOCOL_FILE,
  readPlan,
  recordedProtocolHash,
} from "../src/view-calibration-protocol";
import { fileRecord, reportMarkdown, type CalibrationReport } from "../src/view-calibration-report";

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
const manifest = Manifest.parse(JSON.parse(fileRecord(manifestBytes).text));
const { protocol, record: protocolRecord } = parseProtocol(await readInput(PROTOCOL_FILE));
bindProtocol(
  protocolRecord.sha256,
  recordedProtocolHash(fileRecord(await readInput(DECISIONS_FILE)).text),
  manifest.protocol,
);
if (values["write-blobs"] && manifest.status !== "final") {
  console.error(`--write-blobs needs a final manifest; this one is ${manifest.status}`);
  process.exit(64);
}
const manifestDir = dirname(resolve(values.manifest));
const at = (p: string) => (isAbsolute(p) ? p : join(manifestDir, p));
const plan = planOf(protocol, manifest);
// By name, before any input is touched.
for (const p of [manifest.spec, ...Object.values(manifest.windows)]) refuseHeldOut(at(p));

const { spec, hash } = decodeSpec(await readInput(at(manifest.spec)));
if (hash !== protocol.spec) throw new ManifestRefusal(`the spec ${hash} is not the declared spec ${protocol.spec}`);
const rung = spec.source.rung;
const decoder = await FfmpegDecoder.create(spec.decode);
await decoder.selfTest(await Bun.file(SELF_TEST).bytes());

// Every window, read once, then every camera calibrated.
const windows = await readPlan(plan, async (path, positive) => {
  const w = await readWindow(at(path), positive, rung, decoder);
  console.error(
    `${positive ? "positive" : "other camera"} ${w.label}${w.span ? `: sampled sq ${w.sampled.join(", ")}` : ""}`,
  );
  return w;
});
const policies = checkPolicies(protocol.policies);
const { cameras, finals } = calibrateCameras(windows, policies, rung.width, rung.height, (line) => console.error(line));

// ---------------------------------------------------------------------------------------------------------------
// Report

const report: CalibrationReport = {
  status: manifest.status,
  protocol: protocolRecord,
  manifest: fileRecord(manifestBytes),
  spec: { rung, ffmpeg: decoder.version },
  policies,
  tolerance: AIM_TOLERANCE,
  cameras,
};
await Bun.write(`${values.out}.json`, JSON.stringify(report, null, 2) + "\n");
await Bun.write(`${values.out}.md`, reportMarkdown(report));
console.error(`wrote ${values.out}.json and ${values.out}.md`);

if (values["write-blobs"]) {
  const dir = values["write-blobs"];
  for (const c of cameras) {
    const f = finals.get(c.video);
    if (!f) {
      console.error(`no blobs for ${c.name}: identity ${c.identity.verdict.verdict}, aim ${c.aim.verdict.verdict}`);
      continue;
    }
    v1.checkView(f.identity.mask, f.identity.reference, f.identity.threshold);
    aimKind.checkAim(f.aim, AIM_TOLERANCE);
    const blobs = {
      camera: c.name,
      identity: {
        kind: "sobel_orientation_v1",
        mask: await storeBlob(dir, v1.encodeMask(f.identity.mask)),
        reference: await storeBlob(dir, v1.encodeReference(f.identity.reference)),
        threshold: f.identity.threshold,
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
