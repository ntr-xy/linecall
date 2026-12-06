// Calibrate the view check's two kinds, identity (sobel_orientation_v1) and aim (edge_alignment_v1), for every target
// camera of the protocol, under the protocol declared before any score (TRACKER-DECISIONS.md, "view calibration
// protocol" and its amendments "identity and aim, after the split", "the protocol as committed data", "reads by rung
// and decode, not by spec" and "amended after the provisional run of 6 Dec"). I/O only:
// the protocol's rules are view-calibration-protocol.ts, the calibration view-calibration-camera.ts.
//
//   bun packages/engine/scripts/calibrate-view.ts --manifest <file.json> --out <prefix> [--write-blobs <dir>]
//
// What is calibrated (how windows are read: a rung and a decode; the target cameras, their locations, overlays and positive windows, the other-camera
// negatives, each check's required and reported negatives) is the committed protocol file,
// packages/engine/calibration/view-protocol.json, whose sha256 TRACKER-DECISIONS.md records. The manifest (paths
// absolute, or relative to the manifest's directory) only binds that protocol and says where its windows are here:
//   { "protocol": "<the protocol file's sha256>", "status": "provisional" | "final",
//     "windows": { "<video> <window start> <capture label>" | "<video>.ts": "<capture dir or loose .ts>", ... } }
// Refused unless the protocol file's sha256, the recorded one and the manifest's agree; unless every obstructed
// window's evidence file has its declared sha256; unless every declared held-out window (handcounts/held-out.json, its
// feed's camera by calibration/spec-templates.json; times only, no held-out capture is read) lies in its camera's
// operating group and operating hours, and every target camera has one; if the manifest maps an
// undeclared window or leaves out a declared negative or an `always` positive (a final manifest: any positive); if
// a window is not what its declaration says. Every input is refused if it names
// a held-out capture, by its path and by its resolved path, or if it is a file with more than one hard link, before
// it is read (view-calibration-input.ts). Writes <prefix>.json (embedding the protocol file and the manifest with
// their sha256, both policies, and for each camera whose two checks both pass the spec-shaped view pinning its blobs)
// and <prefix>.md. --write-blobs is refused unless the manifest's status is "final", and writes the blobs of those
// views. Deterministic: the same inputs give the same bytes.

import { dirname, isAbsolute, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { FfmpegDecoder, storeBlob } from "../src/index";
import { HELD_OUT_FILE, HeldOutDeclaration } from "../src/scoring";
import { SpecTemplates } from "../src/spec-build";
import { AIM_TOLERANCE, refuseHeldOut } from "../src/view-calibration";
import { calibrateCameras, viewOf } from "../src/view-calibration-camera";
import { readInput, readWindow } from "../src/view-calibration-input";
import {
  bindProtocol,
  checkEvidence,
  checkHeldOutGroups,
  checkPolicies,
  DECISIONS_FILE,
  operatingOf,
  Manifest,
  parseProtocol,
  planOf,
  PROTOCOL_FILE,
  readPlan,
  recordedProtocolHashes,
} from "../src/view-calibration-protocol";
import { fileRecord, reportMarkdown, type CalibrationReport } from "../src/view-calibration-report";

const ROOT = join(import.meta.dir, "../../..");
const TEMPLATES = join(import.meta.dir, "../calibration/spec-templates.json");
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
const recorded = recordedProtocolHashes(fileRecord(await readInput(DECISIONS_FILE)).text);
bindProtocol(protocolRecord.sha256, recorded, manifest.protocol);
await checkEvidence(protocol, (file) => readInput(join(dirname(PROTOCOL_FILE), file)));
const json = async (path: string): Promise<unknown> => JSON.parse(fileRecord(await readInput(path)).text);
const templates = SpecTemplates.parse(await json(TEMPLATES));
const operating = operatingOf(protocol, templates);
const heldOut = checkHeldOutGroups(
  protocol,
  templates,
  operating,
  HeldOutDeclaration.parse(await json(HELD_OUT_FILE)).windows,
);
if (values["write-blobs"] && manifest.status !== "final") {
  console.error(`--write-blobs needs a final manifest; this one is ${manifest.status}`);
  process.exit(64);
}
const manifestDir = dirname(resolve(values.manifest));
const at = (p: string) => (isAbsolute(p) ? p : join(manifestDir, p));
const plan = planOf(protocol, manifest);
// By name, before any input is touched.
for (const p of Object.values(manifest.windows)) refuseHeldOut(at(p));

const { rung, decode } = protocol.read;
const decoder = await FfmpegDecoder.create(decode);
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
const { cameras, finals } = calibrateCameras(windows, policies, operating, rung.width, rung.height, (line) =>
  console.error(line),
);

// ---------------------------------------------------------------------------------------------------------------
// Report

const report: CalibrationReport = {
  status: manifest.status,
  protocol: protocolRecord,
  recorded,
  manifest: fileRecord(manifestBytes),
  read: protocol.read,
  ffmpeg: decoder.version,
  policies,
  tolerance: AIM_TOLERANCE,
  cameras: cameras.map((c) => {
    const f = finals.get(c.video);
    return { ...c, heldOut: heldOut.get(c.video)!, view: f ? viewOf(f).view : null };
  }),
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
    for (const b of viewOf(f).blobs) await storeBlob(dir, b);
    console.error(`wrote ${c.name}'s blobs to ${dir}`);
  }
}
