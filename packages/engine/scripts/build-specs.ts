// Build the deployment's specs from the final view calibration: every template of calibration/spec-templates.json
// with its camera's view from the report (src/spec-build.ts). No spec is ever edited by hand.
//
//   bun packages/engine/scripts/build-specs.ts --report <calibration.json> --blobs <dir> [--out specs]
//       [--lock packages/engine/calibration/specs.lock.json]
//
// Refused (exit 65, nothing written) unless the report is final and was written under the protocol whose sha256
// TRACKER-DECISIONS.md records last, it read its windows exactly as every template reads (rung and decode), every
// template's camera passed both checks, and every view's blobs are in --blobs with their pinned bytes and are what the
// kinds may pin (the engine's own loader: checkView, checkAim; exit 78 otherwise, as the engine would refuse them).
// Writes <out>/<hash>.json, <out>/blobs/<sha256>.bin and the lock (its `dir` is --out, relative to the repository). Deterministic: the same report and blobs give the same bytes.

import { join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { EngineRefusal } from "../src/errors";
import { BuildRefusal, buildSpecs, lockOf, ReportForBuild, SpecTemplates, viewsFromReport } from "../src/spec-build";
import { IdentityAndAim, loadBlob, storeBlob } from "../src/view";
import { DECISIONS_FILE, recordedProtocolHashes } from "../src/view-calibration-protocol";

const REPO = resolve(import.meta.dir, "../../..");
const TEMPLATES = join(import.meta.dir, "../calibration/spec-templates.json");

const { values } = parseArgs({
  options: {
    report: { type: "string" },
    blobs: { type: "string" },
    out: { type: "string", default: join(REPO, "specs") },
    lock: { type: "string", default: join(import.meta.dir, "../calibration/specs.lock.json") },
  },
});
if (!values.report || !values.blobs) {
  console.error("usage: build-specs.ts --report <calibration.json> --blobs <dir> [--out <specs dir>] [--lock <file>]");
  process.exit(64);
}
const out = resolve(values.out!);
try {
  const templates = SpecTemplates.parse(await Bun.file(TEMPLATES).json());
  const report = ReportForBuild.parse(await Bun.file(values.report).json());
  const views = viewsFromReport(report, recordedProtocolHashes(await Bun.file(DECISIONS_FILE).text()), templates);
  // Every blob loads with its pinned bytes and is what its kind may pin: the engine's own loader.
  for (const [camera, view] of views) {
    await IdentityAndAim.load(view, report.read.rung, values.blobs);
    console.error(`camera ${camera}: blobs check`);
  }
  const built = buildSpecs(templates, views);
  for (const b of built) {
    await Bun.write(join(out, `${b.encoded.hash}.json`), b.encoded.bytes);
    const { identity, aim } = b.encoded.spec.view;
    for (const sha of [identity.mask, identity.reference, aim.reference])
      await storeBlob(join(out, "blobs"), await loadBlob(values.blobs, sha));
    console.log(`${b.name}: ${b.encoded.hash}`);
  }
  await Bun.write(values.lock!, JSON.stringify(lockOf(relative(REPO, out), built), null, 2) + "\n");
  console.error(`wrote ${values.lock}`);
} catch (e) {
  if (e instanceof BuildRefusal) {
    console.error(`build-specs: refusing: ${e.message}`);
    process.exit(65);
  }
  if (e instanceof EngineRefusal) {
    console.error(`build-specs: refusing: ${e.message}`);
    process.exit(78);
  }
  throw e;
}
